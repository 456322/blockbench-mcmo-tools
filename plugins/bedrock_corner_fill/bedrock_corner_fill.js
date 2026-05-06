(function () {
    const PLUGIN_ID = 'bedrock_corner_fill';
    const TOOL_ID = 'bedrock_corner_fill_tool';
    const SETTINGS_ID = 'bedrock_corner_fill_settings';
    const MENU_ID = 'bedrock_corner_fill_menu';
    const PLACEHOLDER_PROP = 'bedrock_corner_fill';

    // SECTION: Constants
    const MARKER_RADIUS = 0.03;
    const MARKER_SEGMENTS = 8;
    const MARKER_RENDER_ORDER = 9999;
    const PREVIEW_RENDER_ORDER = 9998;
    const OUTLINE_RENDER_ORDER = 9999;
    const UV_SEARCH_STEP = 1;
    const UV_MIN_SIZE = 0.01;
    const FLOAT_TOLERANCE = 0.001;
    const DUPLICATE_POINT_THRESHOLD = 0.01;
    const ALPHA_THRESHOLD = 127;
    const MAX_SHRINK_RATIO = 0.9;
    const SHRINK_COT_COEFF = 0.173;
    const SHRINK_CURVED_COT_COEFF = 0.1315;
    const WATCHER_INTERVAL_MS = 2000;
    const MAX_TEXTURE_CACHE_SIZE = 4;
    const TRIANGLE_STATES = {
        PLACEHOLDER: 'placeholder',
        UV_ASSIGNED: 'uv_assigned',
        PAINTED: 'painted',
        // legacy aliases kept for migration; normalizePlaceholderStage collapses them to PAINTED
        SOLID_APPLIED: 'painted',
        TRIANGLE_CUT: 'painted',
        FINALIZE_PREVIEW: 'finalize_preview',
        FINALIZED: 'finalized',
        CREATE: 'placeholder',
        MANAGED: 'uv_assigned',
        APPLIED: 'finalized'
    };
    const PAINT_MODES = {
        NONE: null,
        SOLID: 'solid',
        TRIANGLE_CUT: 'triangle_cut'
    };
    // SECTION: Settings & Persistence
    let fillTool, settingsAction, menuAction;
    let cornerFillPanel;
    let panelSelectionHandler = null;
    let clickedPoints = [];
    let fixedMarkers = [];
    let hoverMarker;
    let lastNonFillerToolId = null;
    let toolWatcherId = null;
    let vertexEditState = null; // { cube, markers:[mesh,mesh,mesh], dragIndex, lastClickTime }
    let cubeProperty;
    const placeholderPreviewMeshes = new Map();
    const finalizePreviewMeshes = new Map();
    const previewUpdateInFlight = new Set();

    const defaultQuickSettings = {
        sourceMode: 'auto',
        pixelSize: 16,
        fillColor: '#ffffff',
        createGroup: false,
        displayAfterCreate: 'triangle_preview',
        postAction: 'placeholder_only'
    };
    const defaultSettings = {
        singleResolution: 64,
        edgesResolution: 16,
        searchReverse: false,
        mode: 'edges',
        paddingPixels: 1,
        sharedRightTriangleSize: 16,
        finalizeStrategy: 'shared_rt',
        tripleCubePreset: 'balanced',
        tripleCubeMaxCubes: 3,
        preservePattern: true,
        enableCornerCaps: false,
        cornerCapsAngleDeg: 50,
        cornerCapsRestarts: 3,
        cornerCapsMaxIter: 60,
        selectionHighlight: 'strong',
        quick: Object.assign({}, defaultQuickSettings)
    };
    let settings = Object.assign({}, defaultSettings);
    try {
        const saved = localStorage.getItem('bedrock_corner_fill_settings');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed.resolution !== undefined && parsed.singleResolution === undefined) {
                parsed.singleResolution = parsed.resolution;
                parsed.edgesResolution = parsed.resolution;
            }
            Object.assign(settings, parsed);
        }
    } catch (e) { /* settings parse failure is non-critical */ }
    settings.quick = Object.assign({}, defaultQuickSettings, settings.quick || {});
    function saveSettings() {
        try { localStorage.setItem('bedrock_corner_fill_settings', JSON.stringify(settings)); }
        catch (e) { /* localStorage write failure is non-critical */ }
    }

    // SECTION: Utility Functions
    function disposeMeshGroup(mesh) {
        if (!mesh) return;
        try {
            if (mesh.parent) mesh.parent.remove(mesh);
            if (mesh.traverse) {
                mesh.traverse(obj => {
                    if (obj.geometry) obj.geometry.dispose();
                    if (obj.material) obj.material.dispose();
                });
            } else {
                if (mesh.geometry) mesh.geometry.dispose();
                if (mesh.material) mesh.material.dispose();
            }
        } catch (e) { console.warn('[corner_fill] disposeMeshGroup', e); }
    }

    function getPaintColor() {
        let color = '#ffffff';
        try {
            if (typeof Modes === 'undefined' || Modes.id !== 'paint') return color;
            if (typeof ColorPanel === 'undefined') return color;
            let c = null;
            if (typeof ColorPanel.get === 'function') c = ColorPanel.get();
            if (!c && ColorPanel.vue) c = ColorPanel.vue.main_color || ColorPanel.vue.value || (ColorPanel.vue._data && ColorPanel.vue._data.main_color);
            if (!c && ColorPanel.color) c = ColorPanel.color;
            if (!c && ColorPanel.hex) c = ColorPanel.hex;
            if (c) {
                if (typeof c === 'string') color = c;
                else if (typeof c.toHexString === 'function') color = c.toHexString();
                else if (typeof c.hex === 'function') color = c.hex();
                else if (c.hex) color = c.hex;
            }
        } catch (err) { console.warn('[corner_fill] getPaintColor', err); }
        return color;
    }

    function checkFormatCompatibility() {
        if (typeof Format === 'undefined' || !Format) return true;
        if (Format.box_uv && !Format.optional_box_uv) {
            Blockbench.showQuickMessage('当前格式仅支持 Box UV，三点补角需要 per-face UV', 3000);
            return false;
        }
        return true;
    }

    function getLineIntersection(p1, d1, p2, d2) {
        const cross = d1.x * d2.y - d1.y * d2.x;
        if (Math.abs(cross) < 1e-6) return p1;
        const t = ((p2.x - p1.x) * d2.y - (p2.y - p1.y) * d2.x) / cross;
        return { x: p1.x + t * d1.x, y: p1.y + t * d1.y };
    }

    function getInwardNormal(A, B, C) {
        let dx = B.x - A.x, dy = B.y - A.y;
        let len = Math.hypot(dx, dy) || 1;
        let nx = -dy / len, ny = dx / len;
        if (nx * (C.x - A.x) + ny * (C.y - A.y) < 0) { nx = -nx; ny = -ny; }
        return { x: nx, y: ny };
    }

    function getVertexAngle(V, A, B) {
        const va = new THREE.Vector3().subVectors(A, V);
        const vb = new THREE.Vector3().subVectors(B, V);
        return va.angleTo(vb);
    }

    function calcAllocSize(w, h, targetPx, keepSquare) {
        if (keepSquare) return { allocW: targetPx, allocH: targetPx };
        const aspect = w / h;
        if (aspect >= 1) return { allocW: targetPx, allocH: Math.max(2, Math.round(targetPx / aspect)) };
        return { allocH: targetPx, allocW: Math.max(2, Math.round(targetPx * aspect)) };
    }

    function pointInTriangle2D(p, a, b, c) {
        const s1 = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
        const s2 = (c.x - b.x) * (p.y - b.y) - (c.y - b.y) * (p.x - b.x);
        const s3 = (a.x - c.x) * (p.y - c.y) - (a.y - c.y) * (p.x - c.x);
        const hasNeg = s1 < -1e-6 || s2 < -1e-6 || s3 < -1e-6;
        const hasPos = s1 > 1e-6 || s2 > 1e-6 || s3 > 1e-6;
        return !(hasNeg && hasPos);
    }

    function getElementOriginVector(element) {
        const origin = (element && element.origin) || [0, 0, 0];
        return new THREE.Vector3(origin[0] || 0, origin[1] || 0, origin[2] || 0);
    }

    function worldToParentPropertySpace(point, parent) {
        const vec = point.clone();
        if (!parent || !parent.mesh) return vec;
        parent.mesh.updateMatrixWorld(true);
        vec.applyMatrix4(new THREE.Matrix4().copy(parent.mesh.matrixWorld).invert());
        if (typeof parent.getTypeBehavior === 'function' && parent.getTypeBehavior('use_absolute_position')) {
            vec.add(getElementOriginVector(parent));
        }
        return vec;
    }

    function parentPropertySpaceToWorld(point, parent) {
        const vec = point.clone();
        if (!parent || !parent.mesh) return vec;
        if (typeof parent.getTypeBehavior === 'function' && parent.getTypeBehavior('use_absolute_position')) {
            vec.sub(getElementOriginVector(parent));
        }
        parent.mesh.updateMatrixWorld(true);
        vec.applyMatrix4(parent.mesh.matrixWorld);
        return vec;
    }

    function getElementParentGroup(element) {
        if (!element || !element.parent || element.parent === 'root') return null;
        if (typeof Group !== 'undefined' && Group.all) {
            return Group.all.find(group => group === element.parent || group.uuid === element.parent) || null;
        }
        return (element.parent && element.parent.type === 'group') ? element.parent : null;
    }

    // SECTION: Marker Management
    function initMarkers() {
        try {
            const g = new THREE.SphereGeometry(MARKER_RADIUS, MARKER_SEGMENTS, MARKER_SEGMENTS);
            const m = new THREE.MeshBasicMaterial({ color: 0x00ff00, depthTest: false, depthWrite: false, transparent: true, opacity: 0.9 });
            hoverMarker = new THREE.Mesh(g, m);
            hoverMarker.renderOrder = MARKER_RENDER_ORDER;
            hoverMarker.visible = false;
            if (Canvas && Canvas.scene) Canvas.scene.add(hoverMarker);
        } catch (e) { console.warn('[corner_fill] initMarkers', e); }
    }

    function addFixedMarker(pos) {
        try {
            const g = new THREE.SphereGeometry(MARKER_RADIUS, MARKER_SEGMENTS, MARKER_SEGMENTS);
            const m = new THREE.MeshBasicMaterial({ color: 0xff0000, depthTest: false, depthWrite: false, transparent: true, opacity: 1.0 });
            const mesh = new THREE.Mesh(g, m);
            mesh.position.copy(pos);
            mesh.renderOrder = MARKER_RENDER_ORDER;
            if (Canvas && Canvas.scene) Canvas.scene.add(mesh);
            fixedMarkers.push(mesh);
        } catch (e) { console.warn('[corner_fill] addFixedMarker', e); }
    }

    function clearFixedMarkers() {
        fixedMarkers.forEach(m => disposeMeshGroup(m));
        fixedMarkers = [];
    }

    function removeAllMarkers() {
        clearFixedMarkers();
        if (hoverMarker) {
            disposeMeshGroup(hoverMarker);
            hoverMarker = null;
        }
    }

    // Vertex-edit submode: show 3 draggable red spheres at the placeholder world points
    // and let the user move them. Committed on pointerup via rebuildPlaceholderGeometry.
    function createVertexHandle(pos) {
        const g = new THREE.SphereGeometry(MARKER_RADIUS * 1.6, MARKER_SEGMENTS, MARKER_SEGMENTS);
        const m = new THREE.MeshBasicMaterial({ color: 0xff3355, depthTest: false, depthWrite: false, transparent: true, opacity: 1.0 });
        const mesh = new THREE.Mesh(g, m);
        mesh.position.copy(pos);
        mesh.renderOrder = MARKER_RENDER_ORDER + 1;
        mesh._corner_fill_vertex_handle = true;
        if (Canvas && Canvas.scene) Canvas.scene.add(mesh);
        return mesh;
    }

    function exitVertexEditMode(options) {
        if (!vertexEditState) return;
        options = options || {};
        const cube = vertexEditState.cube;
        vertexEditState.markers.forEach(m => disposeMeshGroup(m));
        vertexEditState = null;
        if (options.refresh !== false && isPlaceholderCube(cube)) {
            updatePlaceholderPreview(cube);
            applyPlaceholderDisplayState(cube);
        }
    }

    function exitCreateTool(message) {
        clickedPoints = [];
        clearFixedMarkers();
        if (hoverMarker) hoverMarker.visible = false;
        if (isCornerFillToolSelected()) switchBackToPreviousTool(message || '已退出创建模式');
    }

    function isVertexEditingCube(cube) {
        return !!(vertexEditState && vertexEditState.cube === cube);
    }

    function enterVertexEditMode(cube) {
        exitVertexEditMode();
        if (!isPlaceholderCube(cube)) return;
        exitCreateTool();
        syncSinglePlaceholderWorldPoints(cube);
        const pts = (cube[PLACEHOLDER_PROP].points || []).map(p => new THREE.Vector3().fromArray(p));
        if (pts.length !== 3) return;
        vertexEditState = {
            cube,
            markers: pts.map(createVertexHandle),
            dragIndex: -1
        };
        updatePlaceholderPreview(cube);
        applyPlaceholderDisplayState(cube);
        Blockbench.showQuickMessage('顶点编辑：拖动红球修改顶点，点“完成编辑”退出', 2200);
    }

    function toggleVertexEdit(cube) {
        if (isVertexEditingCube(cube)) {
            exitVertexEditMode();
            updatePlaceholderPreview(cube);
            applyPlaceholderDisplayState(cube);
            refreshCornerFillPanels();
            Blockbench.showQuickMessage('已完成顶点编辑', 1200);
            return;
        }
        enterVertexEditMode(cube);
    }

    function rebuildPlaceholderGeometry(cube, worldPoints) {
        if (!isPlaceholderCube(cube) || !worldPoints || worldPoints.length !== 3) return false;
        const solved = solveTrianglePlacement(worldPoints);
        if (!solved) {
            Blockbench.showQuickMessage('三点共线或过近，已忽略', 1600);
            return false;
        }
        const data = cube[PLACEHOLDER_PROP];
        Undo.initEdit({ elements: [cube] });
        try {
            cube.from = [solved.localCenter.x - solved.w / 2, solved.localCenter.y - solved.h / 2, solved.localCenter.z];
            cube.to   = [solved.localCenter.x + solved.w / 2, solved.localCenter.y + solved.h / 2, solved.localCenter.z];
            cube.origin = [solved.localCenter.x, solved.localCenter.y, solved.localCenter.z];
            cube.rotation = solved.rotation.slice();
            data.points = solved.points;
            data.localPoints = solved.localPoints;
            data.lockedSize = [
                cube.to[0] - cube.from[0],
                cube.to[1] - cube.from[1],
                cube.to[2] - cube.from[2]
            ];
            data.lockedRotation = cube.rotation.slice();
            data.lockedOrigin = cube.origin.slice();
            data.local2d = {
                p0: solved.p0, p1: solved.p1, p2: solved.p2,
                minX: solved.minX, maxX: solved.maxX,
                minY: solved.minY, maxY: solved.maxY
            };
            if (cube.preview_controller) {
                try { cube.preview_controller.updateGeometry && cube.preview_controller.updateGeometry(cube); } catch (e) { /* non-critical */ }
                try { cube.preview_controller.updateTransform && cube.preview_controller.updateTransform(cube); } catch (e) { /* non-critical */ }
            }
            updatePlaceholderPreview(cube);
            if (data.stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(cube);
            applyPlaceholderDisplayState(cube);
            Undo.finishEdit('编辑补角顶点', { elements: [cube] });
            return true;
        } catch (err) {
            console.error('[corner_fill] rebuildPlaceholderGeometry', err);
            try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
            return false;
        }
    }

    // SECTION: UV Allocation
    function getElementCornersWorld(element) {
        if (!element || !element.mesh) return [];
        try {
            const mesh = element.mesh;
            mesh.updateMatrixWorld(true);
            if (element.vertices) {
                const corners = [];
                for (const vkey in element.vertices) {
                    const v = element.vertices[vkey];
                    if (v && v.length >= 3) {
                        const vec = new THREE.Vector3(v[0], v[1], v[2]);
                        vec.x -= element.origin[0]; vec.y -= element.origin[1]; vec.z -= element.origin[2];
                        vec.applyMatrix4(mesh.matrixWorld);
                        corners.push(vec);
                    }
                }
                return corners;
            }
            const inf = element.inflate || 0;
            const corners = [];
            for (let i = 0; i < 8; i++) {
                const x = (i & 1) ? element.to[0] + inf : element.from[0] - inf;
                const y = (i & 2) ? element.to[1] + inf : element.from[1] - inf;
                const z = (i & 4) ? element.to[2] + inf : element.from[2] - inf;
                const vec = new THREE.Vector3(x, y, z);
                vec.x -= element.origin[0]; vec.y -= element.origin[1]; vec.z -= element.origin[2];
                vec.applyMatrix4(mesh.matrixWorld);
                corners.push(vec);
            }
            return corners;
        } catch (e) { console.warn('[corner_fill] getElementCornersWorld', e); return []; }
    }

    const UVManager = {
        getPaddingUV(texture) {
            const projW = (texture && texture.uv_width) || (Project && Project.texture_width) || 16;
            const projH = (texture && texture.uv_height) || (Project && Project.texture_height) || 16;
            const texW = (texture && texture.width) || 64;
            const texH = (texture && texture.height) || 64;
            const padPx = Math.max(0, settings.paddingPixels || 0);
            return { x: padPx / (texW / projW), y: padPx / (texH / projH) };
        },

        makeOwner(element, type, faceKey) {
            const data = isPlaceholderCube(element) ? element[PLACEHOLDER_PROP] : null;
            let ownerType = type;
            if (data && data.isGroupHolder) ownerType = 'group_holder';
            else if (data) ownerType = 'placeholder';
            const label = data && data.isGroupHolder
                ? `组 ${((data.groupName || data.groupId || '').slice(-6) || 'UV')}`
                : (element && (element.name || element.uuid || type)) || type;
            return { ownerType, ownerName: faceKey ? `${label} ${faceKey}` : label };
        },

        faceRect(element, face, faceKey, type) {
            if (!face || !face.uv || face.uv.length < 4) return null;
            let u0 = face.uv[0], v0 = face.uv[1], u1 = face.uv[2], v1 = face.uv[3];
            if (face.uv_size && face.uv_size.length >= 2) {
                u1 = u0 + face.uv_size[0];
                v1 = v0 + face.uv_size[1];
            }
            const minX = Math.min(u0, u1), maxX = Math.max(u0, u1);
            const minY = Math.min(v0, v1), maxY = Math.max(v0, v1);
            if (maxX - minX <= UV_MIN_SIZE || maxY - minY <= UV_MIN_SIZE) return null;
            return Object.assign({
                x: minX,
                y: minY,
                w: maxX - minX,
                h: maxY - minY,
                elementUuid: element && element.uuid,
                faceKey,
                textureUuid: face.texture || null,
                isPlaceholder: isPlaceholderCube(element)
            }, this.makeOwner(element, type, faceKey));
        },

        meshFaceRect(mesh, face, faceKey) {
            if (!face || !face.uv) return null;
            const xs = [], ys = [];
            for (let vkey in face.uv) {
                const uv = face.uv[vkey];
                if (uv && uv.length >= 2) {
                    xs.push(uv[0]);
                    ys.push(uv[1]);
                }
            }
            if (!xs.length || !ys.length) return null;
            const minX = Math.min(...xs), maxX = Math.max(...xs);
            const minY = Math.min(...ys), maxY = Math.max(...ys);
            if (maxX - minX <= UV_MIN_SIZE || maxY - minY <= UV_MIN_SIZE) return null;
            return Object.assign({
                x: minX,
                y: minY,
                w: maxX - minX,
                h: maxY - minY,
                elementUuid: mesh && mesh.uuid,
                faceKey,
                textureUuid: face.texture || null,
                isPlaceholder: false
            }, this.makeOwner(mesh, 'mesh', faceKey));
        },

        getOccupiedRects(options) {
            options = options || {};
            const ignoreUuids = new Set(options.ignoreUuids || []);
            const ignoreKeys = new Set(options.ignoreKeys || []);
            const textureUuid = options.textureUuid || null;
            const rects = [];
            if (typeof Cube !== 'undefined' && Cube.all) {
                Cube.all.forEach(cube => {
                    if (!cube || ignoreUuids.has(cube.uuid)) return;
                    try {
                        const isBoxUV = cube.autouv === 1 || (cube.autouv !== 0 && Project && Project.box_uv);
                        if (isBoxUV) {
                            const sx = Math.abs(cube.to[0] - cube.from[0]);
                            const sy = Math.abs(cube.to[1] - cube.from[1]);
                            const sz = Math.abs(cube.to[2] - cube.from[2]);
                            const w = (sz + sx) * 2, h = sz + sy;
                            const key = `${cube.uuid}:box`;
                            if (!ignoreKeys.has(key) && w > UV_MIN_SIZE && h > UV_MIN_SIZE && cube.uv_offset) {
                                rects.push(Object.assign({
                                    x: cube.uv_offset[0],
                                    y: cube.uv_offset[1],
                                    w, h,
                                    elementUuid: cube.uuid,
                                    faceKey: 'box',
                                    textureUuid: null,
                                    isPlaceholder: isPlaceholderCube(cube)
                                }, this.makeOwner(cube, 'cube', 'box')));
                            }
                        } else if (cube.faces) {
                            for (let key in cube.faces) {
                                const face = cube.faces[key];
                                if (textureUuid && face && face.texture && face.texture !== textureUuid) continue;
                                const rect = this.faceRect(cube, face, key, 'cube');
                                if (!rect) continue;
                                const ignoreKey = `${cube.uuid}:${key}`;
                                if (!ignoreKeys.has(ignoreKey)) rects.push(rect);
                            }
                        }
                    } catch (e) { console.warn('[corner_fill] UVManager cube', e); }
                });
            }
            if (typeof Mesh !== 'undefined' && Mesh.all) {
                Mesh.all.forEach(mesh => {
                    if (!mesh || ignoreUuids.has(mesh.uuid) || !mesh.faces) return;
                    try {
                        for (let key in mesh.faces) {
                            const face = mesh.faces[key];
                            if (textureUuid && face && face.texture && face.texture !== textureUuid) continue;
                            const rect = this.meshFaceRect(mesh, face, key);
                            if (!rect) continue;
                            const ignoreKey = `${mesh.uuid}:${key}`;
                            if (!ignoreKeys.has(ignoreKey)) rects.push(rect);
                        }
                    } catch (e) { console.warn('[corner_fill] UVManager mesh', e); }
                });
            }
            return rects;
        },

        overlaps(a, b, padX, padY) {
            return a.x < b.x + b.w + padX &&
                a.x + a.w + padX > b.x &&
                a.y < b.y + b.h + padY &&
                a.y + a.h + padY > b.y;
        },

        findConflicts(rect, options) {
            options = options || {};
            const texture = options.texture || getActiveTexture();
            const pad = this.getPaddingUV(texture);
            return this.getOccupiedRects(options).filter(r => this.overlaps(rect, r, pad.x, pad.y));
        },

        describeConflicts(conflicts) {
            if (!conflicts || !conflicts.length) return '';
            return conflicts.slice(0, 8).map(r => `- ${r.ownerName}`).join('\n') +
                (conflicts.length > 8 ? `\n- 另有 ${conflicts.length - 8} 项` : '');
        },

        resolveConflict(rect, options, onApply) {
            const conflicts = this.findConflicts(rect, options);
            if (!conflicts.length) {
                onApply(rect);
                return;
            }
            Blockbench.showMessageBox({
                title: 'UV 冲突',
                message: `新的 UV 会覆盖：\n${this.describeConflicts(conflicts)}`,
                buttons: ['继续覆盖', '自动避让', '取消']
            }, result => {
                if (result === 0) {
                    onApply(rect);
                } else if (result === 1) {
                    const texture = options && options.texture || getActiveTexture();
                    const px = this.uvRectToPixels(rect, texture);
                    const occupied = this.getOccupiedRects(options);
                    const plan = planUVSpace(px.w, px.h, texture, occupied);
                    if (plan.expand) {
                        const built = buildFinalCanvas(texture, plan);
                        commitTexture(texture, built.canvas, plan);
                    }
                    onApply({ x: plan.u, y: plan.v, w: plan.uv_w, h: plan.uv_h });
                }
            });
        },

        uvRectToPixels(rect, texture) {
            const projW = (texture && texture.uv_width) || (Project && Project.texture_width) || 16;
            const projH = (texture && texture.uv_height) || (Project && Project.texture_height) || 16;
            const ppuX = ((texture && texture.width) || 64) / projW;
            const ppuY = ((texture && texture.height) || 64) / projH;
            return {
                x: Math.floor(rect.x * ppuX),
                y: Math.floor(rect.y * ppuY),
                w: Math.max(1, Math.round(rect.w * ppuX)),
                h: Math.max(1, Math.round(rect.h * ppuY))
            };
        }
    };

    function getOccupiedUVs(options) {
        return UVManager.getOccupiedRects(options).map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
    }

    function findFreeInBounds(usedRects, projW, projH, reqW, reqH, reverse, padUVX, padUVY) {
        if (reqW > projW || reqH > projH) return null;
        const step = UV_SEARCH_STEP;
        if (!reverse) {
            for (let y = 0; y + reqH <= projH + FLOAT_TOLERANCE; y += step) {
                let x = 0, safety = 0;
                while (x + reqW <= projW + FLOAT_TOLERANCE && safety++ < 10000) {
                    let hit = null;
                    for (let r of usedRects) {
                        if (x < r.x + r.w + padUVX && x + reqW + padUVX > r.x &&
                            y < r.y + r.h + padUVY && y + reqH + padUVY > r.y) { hit = r; break; }
                    }
                    if (!hit) return { u: x, v: y };
                    x = Math.max(x + step, hit.x + hit.w + padUVX);
                }
            }
            return null;
        } else {
            for (let y = projH - reqH; y >= 0; y -= step) {
                let x = projW - reqW, safety = 0;
                while (x >= 0 && safety++ < 10000) {
                    let hit = null;
                    for (let r of usedRects) {
                        if (x < r.x + r.w + padUVX && x + reqW + padUVX > r.x &&
                            y < r.y + r.h + padUVY && y + reqH + padUVY > r.y) { hit = r; break; }
                    }
                    if (!hit) return { u: x, v: y };
                    x = Math.min(x - step, hit.x - reqW - padUVX);
                }
            }
            return null;
        }
    }

    function planUVSpace(reqPxW, reqPxH, activeTexture, additionalOccupied) {
        additionalOccupied = additionalOccupied || [];
        let projW = (activeTexture && activeTexture.uv_width) || (Project && Project.texture_width) || 16;
        let projH = (activeTexture && activeTexture.uv_height) || (Project && Project.texture_height) || 16;
        let texW_px = (activeTexture && activeTexture.width) || 64;
        let texH_px = (activeTexture && activeTexture.height) || 64;

        const PPU_X = texW_px / projW, PPU_Y = texH_px / projH;
        const reqUV_W = reqPxW / PPU_X, reqUV_H = reqPxH / PPU_Y;
        const padPx = Math.max(0, settings.paddingPixels || 0);
        const padUVX = padPx / PPU_X, padUVY = padPx / PPU_Y;

        const usedBoxes = UVManager.getOccupiedRects({ textureUuid: activeTexture && activeTexture.uuid }).concat(additionalOccupied);
        let freeUV = findFreeInBounds(usedBoxes, projW, projH, reqUV_W, reqUV_H, settings.searchReverse, padUVX, padUVY);
        let expand = null;

        if (!freeUV) {
            const extendedH = projH + reqUV_H + padUVY;
            freeUV = findFreeInBounds(usedBoxes, projW, extendedH, reqUV_W, reqUV_H, false, padUVX, padUVY);
            if (!freeUV) freeUV = { u: 0, v: projH };
            const newProjH = freeUV.v + reqUV_H;
            const newTexH_px = Math.round(newProjH * PPU_Y);
            expand = { newProjH, newTexH_px, oldProjH: projH };
        }

        return {
            u: freeUV.u, v: freeUV.v, uv_w: reqUV_W, uv_h: reqUV_H,
            px_x: Math.floor(freeUV.u * PPU_X),
            px_y: Math.floor(freeUV.v * PPU_Y),
            px_w: reqPxW, px_h: reqPxH, PPU_X, PPU_Y, expand,
            finalTexW_px: texW_px,
            finalTexH_px: expand ? expand.newTexH_px : texH_px,
            finalProjW: projW,
            finalProjH: expand ? expand.newProjH : projH
        };
    }

    function subAlloc(parent, offsetPxX, offsetPxY, pxW, pxH) {
        return {
            u: parent.u + offsetPxX / parent.PPU_X,
            v: parent.v + offsetPxY / parent.PPU_Y,
            uv_w: pxW / parent.PPU_X, uv_h: pxH / parent.PPU_Y,
            px_x: parent.px_x + offsetPxX, px_y: parent.px_y + offsetPxY,
            px_w: pxW, px_h: pxH,
            PPU_X: parent.PPU_X, PPU_Y: parent.PPU_Y
        };
    }

    // SECTION: Texture Canvas Management
    const textureCanvasCache = new Map();

    function getSafeTextureCanvas(tex, forceFresh) {
        if (!tex) return null;
        if (!forceFresh) {
            const cached = textureCanvasCache.get(tex.uuid);
            if (cached && cached.width === (tex.width || 64) && cached.height === (tex.height || 64)) {
                return cached;
            }
        }
        const canvas = document.createElement('canvas');
        canvas.width = tex.width || 64;
        canvas.height = tex.height || 64;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const sources = [tex.img, tex.source, tex.canvas, tex.image].filter(s => s && s.width > 0 && s.height > 0);
        if (sources.length > 0) {
            try { ctx.drawImage(sources[0], 0, 0); }
            catch (e) { /* drawImage may fail on tainted canvas */ }
        } else if (!forceFresh) {
            const cached = textureCanvasCache.get(tex.uuid);
            if (cached && cached.width === canvas.width && cached.height === canvas.height) {
                try { ctx.drawImage(cached, 0, 0); }
                catch (e) { /* drawImage may fail on tainted canvas */ }
            }
        }
        if (textureCanvasCache.size >= MAX_TEXTURE_CACHE_SIZE) {
            const oldest = textureCanvasCache.keys().next().value;
            textureCanvasCache.delete(oldest);
        }
        textureCanvasCache.set(tex.uuid, canvas);
        return canvas;
    }

    function buildFinalCanvas(activeTexture, plan) {
        const canvas = document.createElement('canvas');
        canvas.width = plan.finalTexW_px;
        canvas.height = plan.finalTexH_px;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const oldCanvas = getSafeTextureCanvas(activeTexture, true);
        if (oldCanvas) {
            try { ctx.drawImage(oldCanvas, 0, 0); }
            catch (e) { /* drawImage may fail on tainted canvas */ }
        }
        return { canvas, ctx };
    }

    function commitTexture(activeTexture, canvas, plan) {
        if (!activeTexture || !canvas) return;
        if (plan && plan.expand) {
            if (typeof Project !== 'undefined' && Project) Project.texture_height = plan.expand.newProjH;
            activeTexture.height = plan.expand.newTexH_px;
            activeTexture.uv_height = plan.expand.newProjH;
        }
        textureCanvasCache.delete(activeTexture.uuid);
        textureCanvasCache.set(activeTexture.uuid, canvas);
        try { activeTexture.fromDataURL(canvas.toDataURL('image/png')); }
        catch (e) { console.warn('[corner_fill] commitTexture', e); }
    }

    function ensureTextureBounds(activeTexture, reqU, reqV) {
        if (!activeTexture) return null;
        const projW = (activeTexture.uv_width) || (Project && Project.texture_width) || 16;
        const projH = (activeTexture.uv_height) || (Project && Project.texture_height) || 16;
        const texW = activeTexture.width || 64;
        const texH = activeTexture.height || 64;
        const ppuX = texW / projW;
        const ppuY = texH / projH;
        const newProjW = Math.max(projW, Math.ceil(reqU));
        const newProjH = Math.max(projH, Math.ceil(reqV));
        if (newProjW === projW && newProjH === projH) return null;

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(newProjW * ppuX));
        canvas.height = Math.max(1, Math.round(newProjH * ppuY));
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const oldCanvas = getSafeTextureCanvas(activeTexture, true);
        if (oldCanvas) {
            try { ctx.drawImage(oldCanvas, 0, 0); }
            catch (e) { /* drawImage may fail on tainted canvas */ }
        }

        activeTexture.width = canvas.width;
        activeTexture.height = canvas.height;
        activeTexture.uv_width = newProjW;
        activeTexture.uv_height = newProjH;
        if (typeof Project !== 'undefined' && Project) {
            Project.texture_width = newProjW;
            Project.texture_height = newProjH;
        }
        textureCanvasCache.delete(activeTexture.uuid);
        textureCanvasCache.set(activeTexture.uuid, canvas);
        try { activeTexture.fromDataURL(canvas.toDataURL('image/png')); }
        catch (e) { console.warn('[corner_fill] ensureTextureBounds', e); }
        return { canvas, ctx, newProjW, newProjH };
    }

    // SECTION: Geometry & Placement
    function solveTrianglePlacement(points) {
        if (!points || points.length !== 3) return null;
        const targetGroup = (typeof Group !== 'undefined' && Group.first_selected) ? Group.first_selected : null;
        let orderedPoints = points;
        let localPoints3d = points.map(point => worldToParentPropertySpace(point, targetGroup));
        // Use the longest edge as the base. This gives the most stable right-triangle split.
        const edgeLens = [
            localPoints3d[0].distanceTo(localPoints3d[1]),
            localPoints3d[1].distanceTo(localPoints3d[2]),
            localPoints3d[2].distanceTo(localPoints3d[0])
        ];
        let le = 0;
        if (edgeLens[1] > edgeLens[le]) le = 1;
        if (edgeLens[2] > edgeLens[le]) le = 2;
        if (le !== 0) {
            orderedPoints = [points[le], points[(le + 1) % 3], points[(le + 2) % 3]];
            localPoints3d = [localPoints3d[le], localPoints3d[(le + 1) % 3], localPoints3d[(le + 2) % 3]];
        }
        const [v0, v1, v2] = localPoints3d;
        const edge01 = new THREE.Vector3().subVectors(v1, v0);
        const edge02 = new THREE.Vector3().subVectors(v2, v0);
        if (edge01.length() < 1e-4 || edge02.length() < 1e-4 || v1.distanceTo(v2) < 1e-4) return null;

        const xAxis = edge01.clone().normalize();
        const normal = new THREE.Vector3().crossVectors(xAxis, edge02);
        const area2 = normal.length();
        const maxEdge = Math.max(edge01.length(), edge02.length(), v1.distanceTo(v2));
        if (area2 < maxEdge * maxEdge * 0.001) return null;
        normal.normalize();
        const yAxis = new THREE.Vector3().crossVectors(normal, xAxis).normalize();

        const p0 = { x: 0, y: 0 };
        const p1 = { x: v1.distanceTo(v0), y: 0 };
        const p2 = { x: edge02.dot(xAxis), y: edge02.dot(yAxis) };
        const minX = Math.min(p0.x, p1.x, p2.x), maxX = Math.max(p0.x, p1.x, p2.x);
        const minY = Math.min(p0.y, p1.y, p2.y), maxY = Math.max(p0.y, p1.y, p2.y);
        const w = maxX - minX, h = maxY - minY;
        if (w < 1e-4 || h < 1e-4) return null;

        const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
        const localCenter = v0.clone().add(xAxis.clone().multiplyScalar(cx)).add(yAxis.clone().multiplyScalar(cy));
        const worldRot = new THREE.Matrix4().makeBasis(xAxis, yAxis, normal);
        const euler = new THREE.Euler().setFromRotationMatrix(worldRot, (typeof Format !== 'undefined' && Format.euler_order) || 'ZYX');

        const localPoints = [p0, p1, p2].map(p => {
            const local = v0.clone()
                .add(xAxis.clone().multiplyScalar(p.x))
                .add(yAxis.clone().multiplyScalar(p.y));
            return [local.x - localCenter.x, local.y - localCenter.y, local.z - localCenter.z];
        });

        return {
            points: orderedPoints.map(p => p.toArray()),
            localPoints,
            targetGroup,
            localCenter,
            rotation: [euler.x * 180 / Math.PI, euler.y * 180 / Math.PI, euler.z * 180 / Math.PI],
            w, h, p0, p1, p2, minX, maxX, minY, maxY,
            xAxis, yAxis, normal, localPoints3d
        };
    }

    // SECTION: 3-Cube Baseline + Nelder-Mead Corner Caps (algorithm.txt)
    // Operates in the 2D plane returned by solveTrianglePlacement (xAxis/yAxis basis).
    const TripleCube = (function () {
        const _sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
        const _add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
        const _mul = (v, k) => ({ x: v.x * k, y: v.y * k });
        const _dot = (a, b) => a.x * b.x + a.y * b.y;
        const _cross = (a, b) => a.x * b.y - a.y * b.x;
        const _len = v => Math.hypot(v.x, v.y);
        const _norm = v => { const l = _len(v) || 1; return { x: v.x / l, y: v.y / l }; };
        const _perp = v => ({ x: -v.y, y: v.x });
        const _clamp = (v, a, b) => Math.max(a, Math.min(b, v));

        function angleAt(V, A, B) {
            const a = _norm(_sub(A, V)), b = _norm(_sub(B, V));
            return Math.acos(Math.max(-1, Math.min(1, _dot(a, b))));
        }
        function pointInTri(p, a, b, c) {
            const s1 = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
            const s2 = (c.x - b.x) * (p.y - b.y) - (c.y - b.y) * (p.x - b.x);
            const s3 = (a.x - c.x) * (p.y - c.y) - (a.y - c.y) * (p.x - c.x);
            return !((s1 < -1e-9 || s2 < -1e-9 || s3 < -1e-9) && (s1 > 1e-9 || s2 > 1e-9 || s3 > 1e-9));
        }
        function pointInPoly(p, poly) {
            let ins = false;
            for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
                if (((yi > p.y) !== (yj > p.y)) && (p.x < (xj - xi) * (p.y - yi) / (yj - yi) + xi)) ins = !ins;
            }
            return ins;
        }
        function lineInter(p1, d1, p2, d2) {
            const c = _cross(d1, d2);
            if (Math.abs(c) < 1e-9) return Object.assign({}, p1);
            const t = ((p2.x - p1.x) * d2.y - (p2.y - p1.y) * d2.x) / c;
            return { x: p1.x + t * d1.x, y: p1.y + t * d1.y };
        }
        function inwardNormal(A, B, C) {
            let n = _norm(_perp(_sub(B, A)));
            if (_dot(n, _sub(C, A)) < 0) n = _mul(n, -1);
            return n;
        }
        function longestEdgeIdx(V) {
            const L = [_len(_sub(V[1], V[0])), _len(_sub(V[2], V[1])), _len(_sub(V[0], V[2]))];
            let m = 0;
            for (let i = 1; i < 3; i++) if (L[i] > L[m]) m = i;
            return m;
        }
        function makeRect(origin, ex, ey, W, H, nx, ny, clip) {
            return {
                corners: [
                    origin,
                    _add(origin, _mul(ex, W)),
                    _add(_add(origin, _mul(ex, W)), _mul(ey, H)),
                    _add(origin, _mul(ey, H))
                ],
                origin, ex, ey, W, H, nx, ny, clipPoly: clip
            };
        }
        function obbAlongEdge(V, i, j) {
            const a = V[i], ex = _norm(_sub(V[j], a)), ey = _perp(ex);
            const pts = V.map(v => ({ x: _dot(_sub(v, a), ex), y: _dot(_sub(v, a), ey) }));
            const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
            const mnX = Math.min.apply(null, xs), mxX = Math.max.apply(null, xs);
            const mnY = Math.min.apply(null, ys), mxY = Math.max.apply(null, ys);
            return { origin: _add(_add(a, _mul(ex, mnX)), _mul(ey, mnY)), ex, ey, W: mxX - mnX, H: mxY - mnY };
        }

        // Constants from plugin head: SHRINK_COT_COEFF / SHRINK_CURVED_COT_COEFF / MAX_SHRINK_RATIO
        const MS = 0.9;
        const MSH = 0.5;
        function combShrink(ang, ps) {
            const s = Math.sin(ang);
            if (s < 1e-6) return 0;
            const c = Math.cos(ang) / s, cc = c > 0 ? Math.sqrt(c) : 0;
            return Math.max(0, ps * (SHRINK_COT_COEFF * c + SHRINK_CURVED_COT_COEFF * cc));
        }
        function shrunkClip(V, mA, mB, ps) {
            const mC = 3 - mA - mB, A = V[mA], B = V[mB], C = V[mC], sh = MSH * ps;
            const nBC = inwardNormal(B, C, A), nCA = inwardNormal(C, A, B);
            const sA = A, sB = _add(B, _mul(nBC, sh)), sC = _add(C, _mul(nCA, sh));
            const dAB = _sub(B, A), dBC = _sub(C, B), dCA = _sub(A, C);
            const o = [];
            o[mA] = lineInter(sC, dCA, sA, dAB);
            o[mB] = lineInter(sA, dAB, sB, dBC);
            o[mC] = lineInter(sB, dBC, sC, dCA);
            return o;
        }
        function stripGeom(V, a, b, c, widthW, ps) {
            const A = V[a], B = V[b], C = V[c];
            let shA = combShrink(angleAt(A, B, C), ps);
            let shB = combShrink(angleAt(B, A, C), ps);
            const eL = _len(_sub(B, A)), mT = eL * MS;
            if (shA + shB > mT && shA + shB > 0) {
                const r = mT / (shA + shB);
                shA *= r; shB *= r;
            }
            const ex = _norm(_sub(B, A));
            let ey = _perp(ex);
            if (_dot(ey, _sub(C, A)) < 0) ey = _mul(ey, -1);
            return { origin: _add(A, _mul(ex, shA)), ex, ey, W: eL - shA - shB, H: widthW, shA, shB };
        }
        function build3c(V, res) {
            const mE = longestEdgeIdx(V);
            const mA = mE, mB = (mE + 1) % 3, mC = (mE + 2) % 3;
            const g = obbAlongEdge(V, mA, mB);
            const ps = Math.max(g.W, g.H) / Math.max(2, res);
            const clip = shrunkClip(V, mA, mB, ps);
            const nxM = Math.max(2, Math.round(g.W / ps));
            const nyM = Math.max(2, Math.round(g.H / ps));
            const rects = [makeRect(g.origin, g.ex, g.ey, g.W, g.H, nxM, nyM, clip)];
            const pairs = [[mB, mC, mA], [mC, mA, mB]];
            for (let i = 0; i < pairs.length; i++) {
                const a = pairs[i][0], b = pairs[i][1], c = pairs[i][2];
                const s = stripGeom(V, a, b, c, 2 * ps, ps);
                if (s.W <= 0) continue;
                const nx = Math.max(2, Math.round(s.W / ps));
                rects.push(makeRect(s.origin, s.ex, s.ey, s.W, s.H, nx, 2, V));
            }
            return { rects, meta: { ps, mE, mA, mB, mC } };
        }
        function buildCornerCube(V, vi, ps, p) {
            const Vc = V[vi];
            const a = (vi + 1) % 3, b = (vi + 2) % 3;
            const eA = _sub(V[a], Vc), eB = _sub(V[b], Vc);
            const lA = _len(eA), lB = _len(eB);
            const longer = _norm(lA >= lB ? eA : eB);
            const shorter = _norm(lA <= lB ? eA : eB);
            const edgeAng = Math.acos(_clamp(_dot(longer, shorter), -1, 1));
            const t = _clamp(p.rot, 0, 1);
            const theta = t * edgeAng;
            const cs = Math.cos(theta), sn = Math.sin(theta);
            const sgn = _cross(longer, shorter) >= 0 ? 1 : -1;
            const ex = { x: longer.x * cs - longer.y * sn * sgn, y: longer.x * sn * sgn + longer.y * cs };
            let ey = _perp(ex);
            const midOpp = _add(V[a], _mul(_sub(V[b], V[a]), 0.5));
            if (_dot(ey, _sub(midOpp, Vc)) < 0) ey = _mul(ey, -1);

            const W = Math.max(0.2, p.size) * ps;
            const H = Math.max(0.2, p.size * p.aspect) * ps;
            const origin = _add(Vc, _add(_mul(ex, -W * p.offsetX), _mul(ey, -H * p.offsetY)));
            const nx = Math.max(3, Math.round(W / ps * 1.5));
            const ny = Math.max(3, Math.round(H / ps * 1.5));
            return makeRect(origin, ex, ey, W, H, nx, ny, V);
        }
        function isCovered(p, data) {
            for (let r = 0; r < data.rects.length; r++) {
                const rect = data.rects[r];
                const d = _sub(p, rect.corners[0]);
                const lx = _dot(d, rect.ex), ly = _dot(d, rect.ey);
                if (lx < 0 || lx > rect.W || ly < 0 || ly > rect.H) continue;
                const psX = rect.W / rect.nx, psY = rect.H / rect.ny;
                const i = _clamp(Math.floor(lx / psX), 0, rect.nx - 1);
                const j = _clamp(Math.floor(ly / psY), 0, rect.ny - 1);
                const cxL = (i + 0.5) * psX, cyL = (j + 0.5) * psY;
                const center = _add(_add(rect.corners[0], _mul(rect.ex, cxL)), _mul(rect.ey, cyL));
                if (pointInPoly(center, rect.clipPoly)) return true;
            }
            return false;
        }
        function computeError(data, V, step) {
            const aX = [V[0].x, V[1].x, V[2].x], aY = [V[0].y, V[1].y, V[2].y];
            for (let i = 0; i < data.rects.length; i++) {
                const r = data.rects[i];
                for (let j = 0; j < 4; j++) { aX.push(r.corners[j].x); aY.push(r.corners[j].y); }
            }
            const mnX = Math.min.apply(null, aX) - 2 * step;
            const mxX = Math.max.apply(null, aX) + 2 * step;
            const mnY = Math.min.apply(null, aY) - 2 * step;
            const mxY = Math.max.apply(null, aY) + 2 * step;
            let FP = 0, FN = 0, TP = 0;
            for (let y = mnY; y <= mxY; y += step) for (let x = mnX; x <= mxX; x += step) {
                const p = { x, y };
                const inT = pointInTri(p, V[0], V[1], V[2]);
                const cov = isCovered(p, data);
                if (inT && cov) TP++;
                else if (!inT && cov) FP++;
                else if (inT && !cov) FN++;
            }
            return { FP, FN, TP, total: FP + FN };
        }
        function nelderMead(f, x0, opts) {
            opts = opts || {};
            const n = x0.length;
            const alpha = 1, gamma = 2, rho = 0.5, sigma = 0.5;
            const maxIter = opts.maxIter || 60;
            const tol = opts.tol || 0.5;
            const delta = opts.delta || [0.5, 0.2, 0.15, 0.15, 0.2];
            const simplex = [{ x: x0.slice(), f: f(x0) }];
            for (let i = 0; i < n; i++) {
                const x = x0.slice();
                x[i] += delta[i];
                simplex.push({ x, f: f(x) });
            }
            for (let iter = 0; iter < maxIter; iter++) {
                simplex.sort((a, b) => a.f - b.f);
                if (simplex[n].f - simplex[0].f < tol) break;
                const centroid = new Array(n).fill(0);
                for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) centroid[j] += simplex[i].x[j];
                for (let j = 0; j < n; j++) centroid[j] /= n;
                const xr = centroid.map((c, j) => c + alpha * (c - simplex[n].x[j]));
                const fr = f(xr);
                if (simplex[0].f <= fr && fr < simplex[n - 1].f) { simplex[n] = { x: xr, f: fr }; continue; }
                if (fr < simplex[0].f) {
                    const xe = centroid.map((c, j) => c + gamma * (xr[j] - c));
                    const fe = f(xe);
                    simplex[n] = fe < fr ? { x: xe, f: fe } : { x: xr, f: fr };
                    continue;
                }
                const xc = centroid.map((c, j) => c + rho * (simplex[n].x[j] - c));
                const fc = f(xc);
                if (fc < simplex[n].f) { simplex[n] = { x: xc, f: fc }; continue; }
                for (let i = 1; i <= n; i++) {
                    for (let j = 0; j < n; j++) simplex[i].x[j] = simplex[0].x[j] + sigma * (simplex[i].x[j] - simplex[0].x[j]);
                    simplex[i].f = f(simplex[i].x);
                }
            }
            simplex.sort((a, b) => a.f - b.f);
            return simplex[0];
        }
        function paramsFromArray(x) {
            return {
                size: Math.max(0.3, x[0]),
                aspect: Math.max(0.15, x[1]),
                offsetX: _clamp(x[2], -0.2, 0.6),
                offsetY: _clamp(x[3], -0.2, 0.6),
                rot: _clamp(x[4], 0, 1)
            };
        }
        const DEFAULT_STARTS = [
            [2.0, 0.7, 0.15, 0.15, 0.5],
            [1.5, 0.5, 0.25, 0.0, 0.0],
            [1.0, 0.4, 0.1, 0.1, 1.0],
            [3.0, 1.0, 0.2, 0.2, 0.3],
            [1.5, 0.3, 0.05, 0.3, 0.7]
        ];
        function optimizeCornerCube(V, vi, baseData, ps, baselineErr, opts) {
            opts = opts || {};
            const restarts = Math.max(1, Math.min(DEFAULT_STARTS.length, opts.restarts || 3));
            const maxIter = opts.maxIter || 60;
            const evalArr = (x) => {
                const p = paramsFromArray(x);
                const cube = buildCornerCube(V, vi, ps, p);
                const data = { rects: baseData.rects.concat([cube]), meta: baseData.meta };
                return computeError(data, V, Math.max(ps * 0.25, 1e-4)).total;
            };
            let best = null;
            for (let i = 0; i < restarts; i++) {
                const r = nelderMead(evalArr, DEFAULT_STARTS[i], { maxIter });
                if (!best || r.f < best.f) best = r;
            }
            return {
                params: paramsFromArray(best.x),
                err: best.f,
                improved: best.f < baselineErr,
                baselineErr
            };
        }
        function sortedByAngle(V) {
            const angs = [0, 1, 2].map(i => angleAt(V[i], V[(i + 1) % 3], V[(i + 2) % 3]));
            return [0, 1, 2].sort((a, b) => angs[a] - angs[b]);
        }
        // Build rects = main 3-cube + up to 2 optimized corner caps when settings allow.
        function buildLayout(V, res, opts) {
            opts = opts || {};
            const maxCubes = Math.max(1, Math.min(5, opts.maxCubes || 5));
            const data0 = build3c(V, res);
            const ps = data0.meta.ps;

            // Trim the base (main + strips) down to maxCubes if maxCubes < 3.
            let baseRects;
            if (maxCubes >= 3) {
                baseRects = data0.rects.slice();
            } else if (maxCubes === 2) {
                // Keep the main OBB + the strip that contains the sharpest vertex.
                const sorted = sortedByAngle(V);
                const sharpVi = sorted[0];
                const mA = data0.meta.mA, mB = data0.meta.mB, mC = data0.meta.mC;
                // build3c pairs: [[mB, mC, mA], [mC, mA, mB]] → strip 1 covers edge mB↔mC,
                // strip 2 covers edge mC↔mA. Pick the strip whose edge-pair contains sharpVi.
                const stripOwnsVi = (idx) =>
                    (idx === 1 && (sharpVi === mB || sharpVi === mC)) ||
                    (idx === 2 && (sharpVi === mC || sharpVi === mA));
                let pick = 1;
                if (!stripOwnsVi(1) && stripOwnsVi(2)) pick = 2;
                baseRects = [data0.rects[0]];
                if (data0.rects[pick]) baseRects.push(data0.rects[pick]);
            } else {
                baseRects = [data0.rects[0]];
            }

            if (!opts.enableCornerCaps || baseRects.length >= maxCubes) {
                return { rects: baseRects, meta: data0.meta, decisions: [] };
            }

            const sorted = sortedByAngle(V);
            const angs = sorted.map(i => angleAt(V[i], V[(i + 1) % 3], V[(i + 2) % 3]));
            const angleThresh = (opts.angleDeg || 50) * Math.PI / 180;

            const currentRects = baseRects.slice();
            const decisions = [];
            const capBudget = Math.min(2, maxCubes - baseRects.length);
            for (let k = 0; k < capBudget; k++) {
                if (angs[k] >= angleThresh) { decisions.push({ vi: sorted[k], skipped: 'angle_too_wide' }); continue; }
                const baseData = { rects: currentRects, meta: data0.meta };
                const step = Math.max(ps * 0.25, 1e-4);
                const baseErr = computeError(baseData, V, step).total;
                const opt = optimizeCornerCube(V, sorted[k], baseData, ps, baseErr, opts);
                if (opt.improved) {
                    const cube = buildCornerCube(V, sorted[k], ps, opt.params);
                    currentRects.push(cube);
                    decisions.push({ vi: sorted[k], added: true, params: opt.params, err: opt.err, baselineErr: baseErr });
                } else {
                    decisions.push({ vi: sorted[k], skipped: 'no_improvement', err: opt.err, baselineErr: baseErr });
                }
            }
            return { rects: currentRects, meta: data0.meta, decisions };
        }

        return { angleAt, longestEdgeIdx, build3c, buildLayout, computeError, sortedByAngle };
    })();

    // SECTION: Placeholder System
    function isPlaceholderCube(cube) {
        return !!(cube && cube[PLACEHOLDER_PROP] && cube[PLACEHOLDER_PROP].kind === 'corner_placeholder');
    }

    function normalizePlaceholderStage(data) {
        if (!data) return TRIANGLE_STATES.PLACEHOLDER;
        if (data.stage === 'create') data.stage = TRIANGLE_STATES.PLACEHOLDER;
        else if (data.stage === 'managed') {
            data.stage = data.texture ? TRIANGLE_STATES.UV_ASSIGNED : TRIANGLE_STATES.PLACEHOLDER;
        } else if (data.stage === 'applied') data.stage = TRIANGLE_STATES.FINALIZED;
        // Legacy: split painted state into stage=painted + paintMode
        else if (data.stage === 'solid_applied') {
            data.stage = TRIANGLE_STATES.PAINTED;
            if (!data.paintMode) data.paintMode = PAINT_MODES.SOLID;
        } else if (data.stage === 'triangle_cut') {
            data.stage = TRIANGLE_STATES.PAINTED;
            if (!data.paintMode) data.paintMode = PAINT_MODES.TRIANGLE_CUT;
        }
        if (!data.stage) data.stage = data.texture ? TRIANGLE_STATES.UV_ASSIGNED : TRIANGLE_STATES.PLACEHOLDER;
        return data.stage;
    }

    function setPlaceholderStage(cube, stage) {
        if (!isPlaceholderCube(cube)) return;
        cube[PLACEHOLDER_PROP].stage = stage || TRIANGLE_STATES.PLACEHOLDER;
    }

    function getPlaceholderStageLabel(cube) {
        const data = cube && cube[PLACEHOLDER_PROP];
        const stage = normalizePlaceholderStage(data);
        if (data && data.isGroupHolder) return '组 UV 占位';
        if (stage === TRIANGLE_STATES.PLACEHOLDER) return '占位';
        if (stage === TRIANGLE_STATES.UV_ASSIGNED) return '已分配 UV';
        if (stage === TRIANGLE_STATES.PAINTED) {
            if (data && data.paintMode === PAINT_MODES.TRIANGLE_CUT) return '已切割贴图';
            return '已应用纯色';
        }
        if (stage === TRIANGLE_STATES.FINALIZE_PREVIEW) return '最终化预览';
        if (stage === TRIANGLE_STATES.FINALIZED) return '已最终化';
        return '占位';
    }

    function findPlaceholderByUuid(uuid) {
        if (!uuid || typeof Cube === 'undefined' || !Cube.all) return null;
        if (typeof OutlinerNode !== 'undefined' && OutlinerNode.uuids && isPlaceholderCube(OutlinerNode.uuids[uuid])) {
            return OutlinerNode.uuids[uuid];
        }
        return Cube.all.find(c => c.uuid === uuid && isPlaceholderCube(c)) || null;
    }

    function refreshCornerFillPanels() {
        if (cornerFillPanel && cornerFillPanel.inside_vue && typeof cornerFillPanel.inside_vue.refresh === 'function') {
            cornerFillPanel.inside_vue.refresh();
        }
    }

    function selectPlaceholdersByUuid(uuids, replace) {
        if (!uuids || !uuids.length) return [];
        const cubes = uuids.map(findPlaceholderByUuid).filter(c => c && !c[PLACEHOLDER_PROP].isGroupHolder);
        if (!cubes.length) return [];
        if (replace !== false && typeof unselectAllElements === 'function') unselectAllElements();
        cubes.forEach(c => { if (typeof c.select === 'function') c.select({ shiftKey: true }); });
        if (typeof updateSelection === 'function') updateSelection();
        refreshCornerFillPanels();
        return cubes;
    }

    function getVisiblePlaceholderProxyMeshes() {
        const meshes = [];
        placeholderPreviewMeshes.forEach((group, uuid) => {
            const cube = findPlaceholderByUuid(uuid);
            if (!cube || cube.visibility === false || cube.locked === true) return;
            const data = cube[PLACEHOLDER_PROP];
            if (!data || data.display !== 'triangle_preview') return;
            group.traverse(child => {
                if (child.isMesh) {
                    child._corner_fill_owner_uuid = uuid;
                    meshes.push(child);
                }
            });
        });
        return meshes;
    }

    function getPlaceholderPalette(cube) {
        try {
            if (typeof markerColors !== 'undefined' && Array.isArray(markerColors) && cube && typeof cube.color === 'number') {
                const entry = markerColors[cube.color % markerColors.length];
                if (entry) {
                    return {
                        fill: entry.pastel || entry.standard || '#9ec4ff',
                        line: entry.standard || entry.pastel || '#5d8cff'
                    };
                }
            }
        } catch (e) { console.warn('[corner_fill] getPlaceholderPalette', e); }
        return { fill: '#9ec4ff', line: '#5d8cff' };
    }

    // Resolve the triangle preview color by stage. Normal placeholders render as
    // solid faces; selection/editing is expressed by the outline, not transparency.
    function getPlaceholderStageVisual(cube) {
        const data = cube && cube[PLACEHOLDER_PROP];
        const stage = normalizePlaceholderStage(data);
        const fill = (data && data.fillColor) || '#ffffff';
        const selected = !!(cube && cube.selected);
        const editing = isVertexEditingCube(cube);
        const highlight = settings.selectionHighlight || 'strong';
        const outline = editing ? '#ff3355' : (selected ? '#ffe066' : '#263449');
        const haloColor = editing ? '#ff3355' : (selected ? '#ffe066' : null);
        const showHalo = (selected || editing) && highlight !== 'off';
        const showVertexDots = showHalo && highlight === 'strong';
        const tintWithWhite = showHalo && highlight !== 'off';
        const baseColor = fill || '#9ec4ff';
        if (stage === TRIANGLE_STATES.FINALIZE_PREVIEW) {
            return { color: baseColor, line: '#ffd35a', haloColor, showHalo, showVertexDots, tintWithWhite, opacity: 1 };
        }
        return { color: baseColor, line: outline, haloColor, showHalo, showVertexDots, tintWithWhite, opacity: 1 };
    }

    function getPlaceholderFaceMaterial(cube, visual) {
        const useShading = !(typeof Settings !== 'undefined' && typeof Settings.get === 'function' && Settings.get('shading') === false);
        const baseHex = (visual && visual.color) || '#9ec4ff';
        let color = new THREE.Color(baseHex);
        if (visual && visual.tintWithWhite) {
            color = color.lerp(new THREE.Color(0xffffff), 0.18);
        }
        const MaterialCtor = useShading ? THREE.MeshLambertMaterial : THREE.MeshBasicMaterial;
        return new MaterialCtor({
            color,
            side: THREE.DoubleSide,
            transparent: false,
            opacity: 1,
            depthWrite: true,
            depthTest: true,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1
        });
    }

    function getPlaceholderPreviewSignature(cube) {
        const data = cube && cube[PLACEHOLDER_PROP];
        if (!data) return '';
        const shading = (typeof Settings !== 'undefined' && typeof Settings.get === 'function') ? Settings.get('shading') : true;
        return JSON.stringify([
            cube.color,
            cube.visibility !== false,
            data.display || 'triangle_preview',
            data.fillColor || '',
            data.stage || '',
            data.paintMode || '',
            cube.selected ? 1 : 0,
            isVertexEditingCube(cube) ? 1 : 0,
            settings.selectionHighlight || 'strong',
            shading
        ]);
    }

    function getSelectedPlaceholder() {
        if (typeof Cube === 'undefined' || !Cube.selected) return null;
        return Cube.selected.find(c => isPlaceholderCube(c)) || (Cube.all && Cube.all.find(c => c.selected && isPlaceholderCube(c))) || null;
    }

    function applyPlaceholderIdentity(cube) {
        if (!cube) return;
        cube.icon = 'fa-draw-polygon';
        if (!cube._corner_fill_orig_getTypeBehavior) {
            const proto = Object.getPrototypeOf(cube);
            cube._corner_fill_orig_getTypeBehavior = proto && proto.getTypeBehavior;
        }
        cube.getTypeBehavior = function (flag) {
            if (flag === 'resizable' || flag === 'stretchable') return false;
            const orig = this._corner_fill_orig_getTypeBehavior;
            if (typeof orig === 'function') return orig.call(this, flag);
            const proto = Object.getPrototypeOf(this);
            return proto && proto.getTypeBehavior ? proto.getTypeBehavior.call(this, flag) : undefined;
        };
    }

    function restoreCubeIdentity(cube) {
        if (!cube) return;
        cube.icon = 'fa-cube';
        if (cube._corner_fill_orig_getTypeBehavior !== undefined) {
            delete cube.getTypeBehavior;
            delete cube._corner_fill_orig_getTypeBehavior;
        }
    }

    function removePlaceholderPreview(cube) {
        const uuid = cube && cube.uuid;
        if (!uuid) return;
        const mesh = placeholderPreviewMeshes.get(uuid);
        if (mesh) {
            disposeMeshGroup(mesh);
            placeholderPreviewMeshes.delete(uuid);
        }
    }

    function removeFinalizePreview(cube) {
        const uuid = cube && cube.uuid;
        if (!uuid) return;
        const mesh = finalizePreviewMeshes.get(uuid);
        if (mesh) {
            disposeMeshGroup(mesh);
            finalizePreviewMeshes.delete(uuid);
        }
    }

    function clearFinalizePreviews() {
        finalizePreviewMeshes.forEach(mesh => disposeMeshGroup(mesh));
        finalizePreviewMeshes.clear();
    }

    function updateFinalizePreview(cube) {
        if (!isPlaceholderCube(cube) || cube[PLACEHOLDER_PROP].isGroupHolder) return false;
        removeFinalizePreview(cube);
        const data = cube[PLACEHOLDER_PROP];
        if (!data.localPoints || data.localPoints.length !== 3) return false;
        try {
            syncSinglePlaceholderWorldPoints(cube);
            const pts = data.points.map(p => new THREE.Vector3().fromArray(p));
            const rects = computeFinalizeRects(pts);
            if (!rects) return false;
            // Each rect: 4 corners c0..c3 -> 4 edges = 8 line endpoints; both rects = 16 endpoints
            const positions = new Float32Array(rects.length * 8 * 3);
            let off = 0;
            rects.forEach(rect => {
                const c = rect.corners;
                const segs = [[0,1],[1,2],[2,3],[3,0]];
                segs.forEach(([a, b]) => {
                    positions[off++] = c[a].x; positions[off++] = c[a].y; positions[off++] = c[a].z;
                    positions[off++] = c[b].x; positions[off++] = c[b].y; positions[off++] = c[b].z;
                });
            });
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            const mat = new THREE.LineBasicMaterial({
                color: 0xffd35a,
                transparent: true,
                opacity: 0.95,
                depthTest: false
            });
            const lines = new THREE.LineSegments(geo, mat);
            lines.name = `corner_finalize_preview_${cube.uuid}`;
            lines.no_export = true;
            lines.renderOrder = OUTLINE_RENDER_ORDER + 2;
            lines._corner_fill_owner_uuid = cube.uuid;
            if (Canvas && Canvas.scene) Canvas.scene.add(lines);
            finalizePreviewMeshes.set(cube.uuid, lines);
            return true;
        } catch (e) {
            console.warn('[corner_fill] updateFinalizePreview', e);
            return false;
        }
    }

    function refreshCubeBaseMesh(cube) {
        if (!cube || !cube.preview_controller) return;
        try { if (cube.preview_controller.updateFaces) cube.preview_controller.updateFaces(cube); } catch (e) { /* non-critical */ }
        try { if (cube.preview_controller.updateGeometry) cube.preview_controller.updateGeometry(cube); } catch (e) { /* non-critical */ }
        try { if (cube.preview_controller.updateTransform) cube.preview_controller.updateTransform(cube); } catch (e) { /* non-critical */ }
    }

    function setPlaceholderBaseMeshVisible(cube, visible) {
        if (!cube || !cube.mesh) return;
        try {
            if (visible) refreshCubeBaseMesh(cube);
            cube.mesh._corner_fill_base_hidden = !visible;
            cube.mesh.visible = visible;
            if (cube.mesh.traverse) {
                cube.mesh.traverse(obj => {
                    if (obj !== cube.mesh && !obj._corner_fill_owner_uuid && obj.visible !== undefined) {
                        obj._corner_fill_base_hidden = !visible;
                        obj.visible = visible;
                    }
                });
            }
        } catch (e) { console.warn('[corner_fill] setPlaceholderBaseMeshVisible', e); }
    }

    function showPlaceholderBaseMesh(cube) {
        setPlaceholderBaseMeshVisible(cube, cube && cube.visibility !== false);
    }

    function applyPlaceholderDisplayState(cube) {
        if (!isPlaceholderCube(cube) || !cube.mesh) return;
        const data = cube[PLACEHOLDER_PROP];
        normalizePlaceholderStage(data);
        try {
            const cubeVisible = cube.visibility !== false;
            const showPreview = cubeVisible && data.display === 'triangle_preview';
            if (showPreview) {
                if (!placeholderPreviewMeshes.has(cube.uuid) && !data.isGroupHolder && !previewUpdateInFlight.has(cube.uuid)) {
                    updatePlaceholderPreview(cube);
                }
                setPlaceholderBaseMeshVisible(cube, false);
            } else {
                removePlaceholderPreview(cube);
                setPlaceholderBaseMeshVisible(cube, cubeVisible);
            }
        } catch (e) { console.warn('[corner_fill] applyPlaceholderDisplayState', e); }
    }

    function setPlaceholderDisplay(cubes, mode, undoName, options) {
        cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
        if (!cubes.length) return;
        options = options || {};
        const previousSelection = options.preserveSelection ? getSelectedNonHolderTriangles().map(c => c.uuid) : null;
        Undo.initEdit({ elements: cubes });
        cubes.forEach(c => {
            c[PLACEHOLDER_PROP].display = mode;
            c[PLACEHOLDER_PROP].showRectangle = mode === 'rectangle_edit';
            updatePlaceholderPreview(c);
            if (c[PLACEHOLDER_PROP].stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(c);
            applyPlaceholderDisplayState(c);
        });
        if (Canvas && Canvas.updateAll) Canvas.updateAll();
        Undo.finishEdit(undoName || '切换补角显示', { elements: cubes });
        if (previousSelection) {
            if (previousSelection.length) selectPlaceholdersByUuid(previousSelection);
            else {
                if (typeof unselectAllElements === 'function') unselectAllElements();
                if (typeof updateSelection === 'function') updateSelection();
                refreshCornerFillPanels();
            }
        } else {
            selectPlaceholdersByUuid(cubes.map(c => c.uuid));
        }
        refreshCornerFillPanels();
    }

    function updatePlaceholderPreview(cube) {
        if (!isPlaceholderCube(cube)) return;
        const data = cube[PLACEHOLDER_PROP];
        if (previewUpdateInFlight.has(cube.uuid)) return;
        previewUpdateInFlight.add(cube.uuid);
        removePlaceholderPreview(cube);
        data._previewSignature = getPlaceholderPreviewSignature(cube);
        if (data.display !== 'triangle_preview') {
            applyPlaceholderDisplayState(cube);
            previewUpdateInFlight.delete(cube.uuid);
            return;
        }
        if (cube.visibility === false) {
            applyPlaceholderDisplayState(cube);
            previewUpdateInFlight.delete(cube.uuid);
            return;
        }
        try {
            if (!cube.mesh) {
                previewUpdateInFlight.delete(cube.uuid);
                return;
            }
            cube.mesh.updateMatrixWorld(true);
            syncSinglePlaceholderWorldPoints(cube);
            const pts = (data.points || []).map(p => new THREE.Vector3().fromArray(p));
            if (pts.length !== 3) {
                previewUpdateInFlight.delete(cube.uuid);
                return;
            }
            applyPlaceholderDisplayState(cube);

            const visual = getPlaceholderStageVisual(cube);
            const normalVec = new THREE.Vector3()
                .crossVectors(
                    new THREE.Vector3().subVectors(pts[1], pts[0]),
                    new THREE.Vector3().subVectors(pts[2], pts[0])
                ).normalize();
            const offset = normalVec.clone().multiplyScalar(FLOAT_TOLERANCE);
            const triPoints = pts.map(point => point.clone().add(offset));

            const faceGeo = new THREE.BufferGeometry();
            faceGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
                triPoints[0].x, triPoints[0].y, triPoints[0].z,
                triPoints[1].x, triPoints[1].y, triPoints[1].z,
                triPoints[2].x, triPoints[2].y, triPoints[2].z
            ]), 3));
            faceGeo.setIndex([0, 1, 2]);
            faceGeo.computeVertexNormals();

            const mat = getPlaceholderFaceMaterial(cube, visual);
            const group = new THREE.Group();
            group.name = `corner_placeholder_preview_${cube.uuid}`;
            group.no_export = true;

            const mesh = new THREE.Mesh(faceGeo, mat);
            mesh.renderOrder = PREVIEW_RENDER_ORDER;
            mesh.no_export = true;
            mesh.name = cube.uuid;
            mesh.isElement = true;
            mesh._corner_fill_owner_uuid = cube.uuid;
            group.add(mesh);

            const lineGeo = new THREE.BufferGeometry();
            lineGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
                triPoints[0].x, triPoints[0].y, triPoints[0].z,
                triPoints[1].x, triPoints[1].y, triPoints[1].z,
                triPoints[1].x, triPoints[1].y, triPoints[1].z,
                triPoints[2].x, triPoints[2].y, triPoints[2].z,
                triPoints[2].x, triPoints[2].y, triPoints[2].z,
                triPoints[0].x, triPoints[0].y, triPoints[0].z
            ]), 3));
            const lineMat = new THREE.LineBasicMaterial({
                color: visual.line || '#263449',
                transparent: false,
                opacity: 1,
                depthTest: false,
                linewidth: 1
            });
            const outline = new THREE.LineSegments(lineGeo, lineMat);
            outline.renderOrder = OUTLINE_RENDER_ORDER;
            outline.no_export = true;
            outline._corner_fill_owner_uuid = cube.uuid;
            group.add(outline);

            // Selection halo: an outward-offset second outline drawn in the triangle plane.
            // Achieves a "thicker" stroke effect since linewidth is unreliable on most GPUs.
            if (visual.showHalo && visual.haloColor) {
                const centroid = new THREE.Vector3()
                    .add(triPoints[0]).add(triPoints[1]).add(triPoints[2]).multiplyScalar(1 / 3);
                const edges = [
                    triPoints[1].clone().sub(triPoints[0]).length(),
                    triPoints[2].clone().sub(triPoints[1]).length(),
                    triPoints[0].clone().sub(triPoints[2]).length()
                ];
                const avgEdge = (edges[0] + edges[1] + edges[2]) / 3;
                const haloOffset = Math.max(avgEdge * 0.012, 0.008);
                const expand = (p) => p.clone().sub(centroid).normalize().multiplyScalar(haloOffset).add(p);
                const h0 = expand(triPoints[0]);
                const h1 = expand(triPoints[1]);
                const h2 = expand(triPoints[2]);
                const haloGeo = new THREE.BufferGeometry();
                haloGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
                    h0.x, h0.y, h0.z, h1.x, h1.y, h1.z,
                    h1.x, h1.y, h1.z, h2.x, h2.y, h2.z,
                    h2.x, h2.y, h2.z, h0.x, h0.y, h0.z
                ]), 3));
                const haloMat = new THREE.LineBasicMaterial({
                    color: visual.haloColor,
                    transparent: false,
                    opacity: 1,
                    depthTest: false,
                    linewidth: 1
                });
                const halo = new THREE.LineSegments(haloGeo, haloMat);
                halo.renderOrder = OUTLINE_RENDER_ORDER + 1;
                halo.no_export = true;
                halo._corner_fill_owner_uuid = cube.uuid;
                group.add(halo);
            }

            // Vertex anchor dots — a strong selection indicator independent of line width.
            if (visual.showVertexDots && visual.haloColor) {
                const dotRadius = MARKER_RADIUS * 1.2;
                const dotGeo = new THREE.SphereGeometry(dotRadius, MARKER_SEGMENTS, MARKER_SEGMENTS);
                const dotMat = new THREE.MeshBasicMaterial({
                    color: visual.haloColor,
                    depthTest: false,
                    depthWrite: false,
                    transparent: true,
                    opacity: 0.95
                });
                triPoints.forEach((tp) => {
                    const dot = new THREE.Mesh(dotGeo, dotMat);
                    dot.position.copy(tp);
                    dot.renderOrder = OUTLINE_RENDER_ORDER + 2;
                    dot.no_export = true;
                    dot._corner_fill_owner_uuid = cube.uuid;
                    group.add(dot);
                });
            }

            group._corner_fill_owner_uuid = cube.uuid;
            if (Canvas && Canvas.scene) Canvas.scene.add(group);
            placeholderPreviewMeshes.set(cube.uuid, group);
            applyPlaceholderDisplayState(cube);
            if (Canvas && Canvas.updateAll) Canvas.updateAll();
        } catch (e) { console.warn('[corner_fill] updatePlaceholderPreview', e); }
        finally { previewUpdateInFlight.delete(cube.uuid); }
    }

    function refreshAllPlaceholderPreviews() {
        placeholderPreviewMeshes.forEach(mesh => disposeMeshGroup(mesh));
        placeholderPreviewMeshes.clear();
        if (typeof Cube === 'undefined' || !Cube.all) return;
        Cube.all.forEach(cube => {
            if (isPlaceholderCube(cube)) {
                normalizePlaceholderStage(cube[PLACEHOLDER_PROP]);
                updatePlaceholderPreview(cube);
                if (cube[PLACEHOLDER_PROP].stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(cube);
                applyPlaceholderDisplayState(cube);
            }
        });
    }

    function reapplyAllPlaceholderDisplayStates() {
        if (typeof Cube === 'undefined' || !Cube.all) return;
        Cube.all.forEach(cube => {
            if (isPlaceholderCube(cube)) {
                normalizePlaceholderStage(cube[PLACEHOLDER_PROP]);
                applyPlaceholderDisplayState(cube);
            }
        });
    }

    function createPlaceholderFromPoints(points) {
        if (!checkFormatCompatibility()) return;
        const solved = solveTrianglePlacement(points);
        if (!solved) {
            Blockbench.showQuickMessage('三点无效，无法创建补角占位面', 2200);
            return;
        }

        const targetPx = settings.mode === 'single' ? settings.singleResolution : settings.edgesResolution;
        const size = calcAllocSize(solved.w, solved.h, targetPx, false);

        Undo.initEdit({ elements: [], outliner: true, selection: true });
        try {
            const cube = new Cube({
                name: 'corner_placeholder',
                from: [solved.localCenter.x - solved.w / 2, solved.localCenter.y - solved.h / 2, solved.localCenter.z],
                to: [solved.localCenter.x + solved.w / 2, solved.localCenter.y + solved.h / 2, solved.localCenter.z],
                origin: [solved.localCenter.x, solved.localCenter.y, solved.localCenter.z],
                rotation: solved.rotation,
                autouv: 0
            });
            for (const name in cube.faces) {
                const f = cube.faces[name];
                if (name === 'south') {
                    f.texture = null;
                    f.uv = [0, 0, 0, 0];
                } else {
                    f.texture = null;
                    f.uv = [0, 0, 0, 0];
                    if ('enabled' in f) f.enabled = false;
                }
            }
            cube[PLACEHOLDER_PROP] = {
                kind: 'corner_placeholder',
                stage: TRIANGLE_STATES.PLACEHOLDER,
                paintMode: PAINT_MODES.NONE,
                display: 'triangle_preview',
                mode: settings.mode === 'single' ? 'fast' : 'quality',
                fillColor: getPaintColor(),
                texture: null,
                groupId: null,
                points: solved.points,
                localPoints: solved.localPoints,
                suggestedPixels: { w: size.allocW, h: size.allocH },
                lockedSize: [
                    cube.to[0] - cube.from[0],
                    cube.to[1] - cube.from[1],
                    cube.to[2] - cube.from[2]
                ],
                lockedRotation: cube.rotation.slice(),
                lockedOrigin: cube.origin.slice(),
                local2d: {
                    p0: solved.p0, p1: solved.p1, p2: solved.p2,
                    minX: solved.minX, maxX: solved.maxX,
                    minY: solved.minY, maxY: solved.maxY
                }
            };
            applyPlaceholderIdentity(cube);
            if (solved.targetGroup) cube.addTo(solved.targetGroup);
            cube.init();
            if (typeof unselectAllElements === 'function') unselectAllElements();
            if (typeof cube.select === 'function') cube.select();
            updatePlaceholderPreview(cube);
            Undo.finishEdit('创建补角占位面', { elements: [cube], outliner: true, selection: true });
            refreshCornerFillPanels();
            Blockbench.showQuickMessage('已创建补角占位面，可在面板继续处理', 2200);
        } catch (err) {
            console.error('[bedrock_corner_fill] create placeholder failed', err);
            try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
            Blockbench.showQuickMessage('创建补角占位面失败: ' + (err.message || err), 3000);
        }
    }

    // SECTION: Shared Right Triangle Atlas
    const SharedRightTriangleAtlas = {
        // key = `${textureUuid}_${color}_${size}` -> patch{u,v,uv_w,uv_h,px_x,px_y,size,textureUuid,color}
        patches: new Map(),

        keyOf(textureUuid, color, size) {
            return `${textureUuid}_${color.toLowerCase()}_${size}`;
        },

        get(textureUuid, color, size) {
            return this.patches.get(this.keyOf(textureUuid, color, size)) || null;
        },

        register(textureUuid, color, size, patch) {
            this.patches.set(this.keyOf(textureUuid, color, size), patch);
        },

        invalidate(textureUuid) {
            if (!textureUuid) { this.patches.clear(); return; }
            const prefix = textureUuid + '_';
            for (const k of Array.from(this.patches.keys())) {
                if (k.startsWith(prefix)) this.patches.delete(k);
            }
        }
    };

    // Draw a bottom-left right triangle into the texture atlas and return its patch.
    // additionalOccupied contains patches allocated in this batch before they are attached to cubes.
    function markSharedRightTriangleResult(cube, placeholder, color, patch) {
        if (!cube || !placeholder) return cube;
        const data = placeholder[PLACEHOLDER_PROP] || {};
        cube[PLACEHOLDER_PROP] = {
            kind: 'shared_right_triangle_result',
            strategy: 'shared_right_triangle',
            sourceUuid: placeholder.uuid,
            sourceGroupId: data.groupId || null,
            fillColor: color,
            patch: Object.assign({}, patch)
        };
        restoreCubeIdentity(cube);
        return cube;
    }

    function drawSharedRightTrianglePatch(texture, color, size, additionalOccupied) {
        if (!texture) return null;
        const cached = SharedRightTriangleAtlas.get(texture.uuid, color, size);
        if (cached) return cached;
        // 鍦ㄨ创鍥句笂鍒嗛厤绌洪棿
        const plan = planUVSpace(size, size, texture, additionalOccupied || []);
        const built = buildFinalCanvas(texture, plan);
        const ctx = built.ctx;

        // Patch UV convention: the right angle is at the patch bottom-left.
        //   (u0, v0+h)  = 鐩磋 F           瀵瑰簲 cube 灞€閮?(-W/2, -H/2)
        //   (u0+w, v0+h)= 搴曡竟绔偣 (BR)     瀵瑰簲 cube 灞€閮?(+W/2, -H/2)
        //   (u0, v0)    = 绗笁鐐?C (TL)     瀵瑰簲 cube 灞€閮?(-W/2, +H/2)
        // Triangle pixel points are (px_x, px_y+size), (px_x+size, px_y+size), (px_x, px_y).
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(plan.px_x,           plan.px_y + size);
        ctx.lineTo(plan.px_x + size,    plan.px_y + size);
        ctx.lineTo(plan.px_x,           plan.px_y);
        ctx.closePath();
        ctx.clip();
        ctx.fillStyle = color;
        ctx.fillRect(plan.px_x, plan.px_y, size, size);
        ctx.restore();

        // alpha 浜屽€煎寲
        const img = ctx.getImageData(plan.px_x, plan.px_y, size, size);
        for (let i = 3; i < img.data.length; i += 4) {
            img.data[i] = img.data[i] > ALPHA_THRESHOLD ? 255 : 0;
        }
        ctx.putImageData(img, plan.px_x, plan.px_y);

        commitTexture(texture, built.canvas, plan);

        const patch = {
            u: plan.u, v: plan.v,
            uv_w: plan.uv_w, uv_h: plan.uv_h,
            px_x: plan.px_x, px_y: plan.px_y,
            size, color,
            textureUuid: texture.uuid
        };
        SharedRightTriangleAtlas.register(texture.uuid, color, size, patch);
        return patch;
    }

    function splitTriangleAtAltitude(localPoints3d) {
        // Pick the longest edge.
        const lens = [
            localPoints3d[0].distanceTo(localPoints3d[1]),
            localPoints3d[1].distanceTo(localPoints3d[2]),
            localPoints3d[2].distanceTo(localPoints3d[0])
        ];
        let le = 0;
        if (lens[1] > lens[le]) le = 1;
        if (lens[2] > lens[le]) le = 2;
        const A = localPoints3d[le];
        const B = localPoints3d[(le + 1) % 3];
        const C = localPoints3d[(le + 2) % 3];

        const AB = new THREE.Vector3().subVectors(B, A);
        const AC = new THREE.Vector3().subVectors(C, A);
        const t = Math.max(0, Math.min(1, AC.dot(AB) / AB.lengthSq()));
        const F = A.clone().add(AB.clone().multiplyScalar(t));

        const normal = new THREE.Vector3().crossVectors(AB, AC);
        if (normal.lengthSq() < 1e-10) return null;
        normal.normalize();
        return { A, B, C, F, normal, t };
    }

    // Build one rectangular cube face using the shared right-triangle patch.
    // Shared right-triangle basis: F is the right-angle vertex, ex points F->endpoint,
    // ey points F->C. When the cross product disagrees with the triangle normal we swap
    // ex/ey (and W/H) so the cube's south face stays aligned with the UV patch BL corner.
    // Returns { ex, ey, normal, W, H, localCenter, rotation, corners[4] }.
    function computeRightTriangleBasis(F, endpoint, C, triangleNormal) {
        let exVec = new THREE.Vector3().subVectors(endpoint, F);
        let eyVec = new THREE.Vector3().subVectors(C, F);
        let W = exVec.length();
        let H = eyVec.length();
        if (W < 1e-4 || H < 1e-4) return null;
        exVec.normalize();
        eyVec.normalize();

        const cubeNormal = new THREE.Vector3().crossVectors(exVec, eyVec).normalize();
        if (triangleNormal && cubeNormal.dot(triangleNormal) < 0) {
            const tmpV = exVec; exVec = eyVec; eyVec = tmpV;
            const tmpL = W; W = H; H = tmpL;
        }

        const localCenter = F.clone()
            .add(exVec.clone().multiplyScalar(W / 2))
            .add(eyVec.clone().multiplyScalar(H / 2));

        const finalNormal = new THREE.Vector3().crossVectors(exVec, eyVec).normalize();
        const worldRot = new THREE.Matrix4().makeBasis(exVec, eyVec, finalNormal);
        const euler = new THREE.Euler().setFromRotationMatrix(worldRot, (typeof Format !== 'undefined' && Format.euler_order) || 'ZYX');
        const rotation = [euler.x * 180 / Math.PI, euler.y * 180 / Math.PI, euler.z * 180 / Math.PI];

        // 4 corners aligning with the UV patch (BL=F):
        //   c0=F, c1=F+W*ex, c2=F+W*ex+H*ey, c3=F+H*ey
        const c0 = F.clone();
        const c1 = F.clone().add(exVec.clone().multiplyScalar(W));
        const c2 = F.clone().add(exVec.clone().multiplyScalar(W)).add(eyVec.clone().multiplyScalar(H));
        const c3 = F.clone().add(eyVec.clone().multiplyScalar(H));

        return {
            ex: exVec, ey: eyVec, normal: finalNormal,
            W, H, localCenter, rotation,
            corners: [c0, c1, c2, c3]
        };
    }

    // Compute the two final cube outlines (in world space) for a triangle, used by both
    // the finalize preview and the actual cube generation so they cannot diverge.
    // Returns [{F, endpoint, C, normal, ex, ey, W, H, localCenter, rotation, corners[4]}, ...] (length 2)
    function computeFinalizeRects(worldPoints) {
        if (!worldPoints || worldPoints.length !== 3) return null;
        const split = splitTriangleAtAltitude(worldPoints);
        if (!split) return null;
        const { A, B, C, F, normal } = split;
        const rAFC = computeRightTriangleBasis(F, A, C, normal);
        const rFBC = computeRightTriangleBasis(F, B, C, normal);
        if (!rAFC || !rFBC) return null;
        return [
            Object.assign({ F, endpoint: A, C, normal: normal.clone() }, rAFC),
            Object.assign({ F, endpoint: B, C, normal: normal.clone() }, rFBC)
        ];
    }

    function buildSharedRightTriangleCube(F, endpoint, C, normal, patch, parentGroup, name) {
        const basis = computeRightTriangleBasis(F, endpoint, C, normal);
        if (!basis) return null;
        const { W, H, localCenter, rotation } = basis;

        const cube = new Cube({
            name: name || 'corner_shared_rt',
            from: [localCenter.x - W / 2, localCenter.y - H / 2, localCenter.z],
            to:   [localCenter.x + W / 2, localCenter.y + H / 2, localCenter.z],
            origin: [localCenter.x, localCenter.y, localCenter.z],
            rotation, autouv: 0
        });

        const u0 = patch.u, v0 = patch.v, w = patch.uv_w, h = patch.uv_h;
        // patch BL aligns to cube F=(-W/2,-H/2); face.uv = [u_TL, v_TL, u_BR, v_BR]
        const uvArr = [u0, v0, u0 + w, v0 + h];

        for (const fname in cube.faces) {
            const f = cube.faces[fname];
            if (fname === 'south') {
                f.texture = patch.textureUuid;
                f.uv = uvArr.slice();
                f.uv_size = [w, h];
            } else {
                f.texture = null;
                f.uv = [0, 0, 0, 0];
            }
        }
        if (parentGroup) cube.addTo(parentGroup);
        cube.init();
        return cube;
    }

    // SECTION: 3-Cube Finalize Path
    // For each 2D rect from TripleCube.buildLayout, allocate a rectangular atlas patch
    // sized nx*px × ny*px, fill pixels whose centers fall inside rect.clipPoly with color,
    // and build a 3D cube whose south face uses that patch.
    function pointInPoly2D(p, poly) {
        let ins = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
            if (((yi > p.y) !== (yj > p.y)) && (p.x < (xj - xi) * (p.y - yi) / (yj - yi) + xi)) ins = !ins;
        }
        return ins;
    }
    function drawTripleCubeRectPatch(texture, color, rect, pxPerUnit, additionalOccupied, sampler) {
        if (!texture) return null;
        const pxW = Math.max(1, Math.round(rect.W * pxPerUnit));
        const pxH = Math.max(1, Math.round(rect.H * pxPerUnit));
        const plan = planUVSpace(pxW, pxH, texture, additionalOccupied || []);
        const built = buildFinalCanvas(texture, plan);
        const ctx = built.ctx;

        // Sample pixel centers in rect-local (world-2D) space; fill those inside clipPoly.
        const img = ctx.getImageData(plan.px_x, plan.px_y, pxW, pxH);
        const rgba = hexToRgb(color);
        const fr = rgba.r, fg = rgba.g, fb = rgba.b;
        for (let py = 0; py < pxH; py++) {
            for (let px = 0; px < pxW; px++) {
                // rect-local coords of the pixel center: (u, v) in [0, W] × [0, H]
                const lu = (px + 0.5) / pxW * rect.W;
                const lv = (py + 0.5) / pxH * rect.H;
                const wx = rect.corners[0].x + rect.ex.x * lu + rect.ey.x * lv;
                const wy = rect.corners[0].y + rect.ex.y * lu + rect.ey.y * lv;
                const inside = !rect.clipPoly || pointInPoly2D({ x: wx, y: wy }, rect.clipPoly);
                const idx = (py * pxW + px) * 4;
                if (inside) {
                    let r = fr, g = fg, b = fb;
                    if (sampler) {
                        const s = sampler(wx, wy);
                        if (s && s.a > 16) { r = s.r; g = s.g; b = s.b; }
                    }
                    img.data[idx] = r; img.data[idx + 1] = g; img.data[idx + 2] = b; img.data[idx + 3] = 255;
                } else {
                    img.data[idx] = 0; img.data[idx + 1] = 0; img.data[idx + 2] = 0; img.data[idx + 3] = 0;
                }
            }
        }
        ctx.putImageData(img, plan.px_x, plan.px_y);
        commitTexture(texture, built.canvas, plan);

        return {
            u: plan.u, v: plan.v, uv_w: plan.uv_w, uv_h: plan.uv_h,
            px_x: plan.px_x, px_y: plan.px_y, px_w: pxW, px_h: pxH,
            textureUuid: texture.uuid, color
        };
    }

    function hexToRgb(hex) {
        const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!m) return { r: 255, g: 255, b: 255 };
        let s = m[1];
        if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
        return { r: parseInt(s.slice(0, 2), 16), g: parseInt(s.slice(2, 4), 16), b: parseInt(s.slice(4, 6), 16) };
    }

    // Build a 3D cube for a 2D rect in solved.xAxis/yAxis plane anchored at solved.localPoints3d[0].
    // Rect pixel (0,0)[top-left] corresponds to rect-local (u=0, v=H)→corner c3; we pick
    // uv orientation so that the south face shows the patch right-side-up.
    function buildTripleCubeFromRect2D(rect, solved, placeholder, patch, parentGroup, name) {
        if (!solved || !rect || !patch) return null;
        const xAxis = solved.xAxis, yAxis = solved.yAxis;
        const planeOrigin = solved.localPoints3d[0];
        // rect.origin is in the 2D plane; lift to 3D using planeOrigin + xAxis*x + yAxis*y.
        // Pick world-space ex/ey/normal so the cube is aligned with the rect's basis.
        const exVec = xAxis.clone().multiplyScalar(rect.ex.x).add(yAxis.clone().multiplyScalar(rect.ex.y)).normalize();
        const eyVec = xAxis.clone().multiplyScalar(rect.ey.x).add(yAxis.clone().multiplyScalar(rect.ey.y)).normalize();
        const normalVec = new THREE.Vector3().crossVectors(exVec, eyVec).normalize();
        const origin3D = planeOrigin.clone()
            .add(xAxis.clone().multiplyScalar(rect.origin.x))
            .add(yAxis.clone().multiplyScalar(rect.origin.y));
        const localCenter = origin3D.clone()
            .add(exVec.clone().multiplyScalar(rect.W / 2))
            .add(eyVec.clone().multiplyScalar(rect.H / 2));
        const worldRot = new THREE.Matrix4().makeBasis(exVec, eyVec, normalVec);
        const euler = new THREE.Euler().setFromRotationMatrix(worldRot, (typeof Format !== 'undefined' && Format.euler_order) || 'ZYX');
        const rotation = [euler.x * 180 / Math.PI, euler.y * 180 / Math.PI, euler.z * 180 / Math.PI];

        const W = rect.W, H = rect.H;
        const cube = new Cube({
            name: name || 'corner_triple_cube',
            from: [localCenter.x - W / 2, localCenter.y - H / 2, localCenter.z],
            to:   [localCenter.x + W / 2, localCenter.y + H / 2, localCenter.z],
            origin: [localCenter.x, localCenter.y, localCenter.z],
            rotation, autouv: 0
        });

        // Patch maps (px=0..pxW, py=0..pxH) where (px=0,py=0) is top-left. The south face
        // UV convention is [u_TL, v_TL, u_BR, v_BR]. Our patch was sampled so py=0 is
        // rect.ey == 0 (i.e. the origin/ey-low side), so flip vertically to display upright.
        const u0 = patch.u, vp = patch.v, w = patch.uv_w, h = patch.uv_h;
        const uvArr = [u0, vp + h, u0 + w, vp];
        for (const fname in cube.faces) {
            const f = cube.faces[fname];
            if (fname === 'south') {
                f.texture = patch.textureUuid;
                f.uv = uvArr.slice();
                f.uv_size = [w, h];
            } else {
                f.texture = null;
                f.uv = [0, 0, 0, 0];
            }
        }
        if (parentGroup) cube.addTo(parentGroup);
        cube.init();
        if (placeholder) {
            cube[PLACEHOLDER_PROP] = {
                kind: 'triple_cube_result',
                strategy: 'triple_cube',
                sourceUuid: placeholder.uuid,
                sourceGroupId: (placeholder[PLACEHOLDER_PROP] && placeholder[PLACEHOLDER_PROP].groupId) || null,
                fillColor: patch.color,
                patch: Object.assign({}, patch)
            };
            restoreCubeIdentity(cube);
        }
        return cube;
    }

    function resolveTripleCubeOpts() {
        const p = settings.tripleCubePreset || 'balanced';
        const angleDeg = settings.cornerCapsAngleDeg || 50;
        const restarts = settings.cornerCapsRestarts || 3;
        const maxIter = settings.cornerCapsMaxIter || 60;
        switch (p) {
            case 'minimal':  return { maxCubes: 1, enableCornerCaps: false };
            case 'low_cube': return { maxCubes: 2, enableCornerCaps: false };
            case 'balanced': return { maxCubes: 3, enableCornerCaps: false };
            case 'accurate': return { maxCubes: 5, enableCornerCaps: true, angleDeg, restarts, maxIter };
            case 'custom':
            default:
                return {
                    maxCubes: Math.max(1, Math.min(5, settings.tripleCubeMaxCubes || 3)),
                    enableCornerCaps: !!settings.enableCornerCaps,
                    angleDeg, restarts, maxIter
                };
        }
    }

    function buildPatternSampler(placeholder) {
        if (!settings.preservePattern) return null;
        const data = placeholder && placeholder[PLACEHOLDER_PROP];
        if (!data || data.paintMode !== PAINT_MODES.TRIANGLE_CUT) return null;
        const face = placeholder.faces && placeholder.faces.south;
        if (!face || !face.texture || !data.local2d) return null;
        const srcTex = (typeof Texture !== 'undefined' && Texture.all)
            ? Texture.all.find(t => t.uuid === face.texture) : null;
        if (!srcTex) return null;
        const projW = srcTex.uv_width || (typeof Project !== 'undefined' && Project.texture_width) || 16;
        const projH = srcTex.uv_height || (typeof Project !== 'undefined' && Project.texture_height) || 16;
        const ppuX = (srcTex.width || 64) / projW;
        const ppuY = (srcTex.height || 64) / projH;
        const uv = face.uv || [0, 0, 0, 0];
        const pxX = Math.floor(Math.min(uv[0], uv[2]) * ppuX);
        const pxY = Math.floor(Math.min(uv[1], uv[3]) * ppuY);
        const pxW = Math.max(1, Math.round(Math.abs(uv[2] - uv[0]) * ppuX));
        const pxH = Math.max(1, Math.round(Math.abs(uv[3] - uv[1]) * ppuY));
        if (pxW <= 0 || pxH <= 0) return null;
        const canvas = getSafeTextureCanvas(srcTex, false);
        if (!canvas) return null;
        const tmp = document.createElement('canvas');
        tmp.width = pxW; tmp.height = pxH;
        const tctx = tmp.getContext('2d');
        tctx.imageSmoothingEnabled = false;
        try {
            tctx.drawImage(canvas, pxX, pxY, pxW, pxH, 0, 0, pxW, pxH);
        } catch (e) { return null; }
        let imgData;
        try { imgData = tctx.getImageData(0, 0, pxW, pxH).data; }
        catch (e) { return null; }
        const L = data.local2d;
        const W2d = L.maxX - L.minX, H2d = L.maxY - L.minY;
        if (!(W2d > 0) || !(H2d > 0)) return null;
        return function sample(wx, wy) {
            const nx = (wx - L.minX) / W2d;
            const ny = (wy - L.minY) / H2d;
            if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;
            const sx = Math.min(pxW - 1, Math.max(0, Math.floor(nx * pxW)));
            const sy = Math.min(pxH - 1, Math.max(0, Math.floor((1 - ny) * pxH)));
            const i = (sy * pxW + sx) * 4;
            return { r: imgData[i], g: imgData[i + 1], b: imgData[i + 2], a: imgData[i + 3] };
        };
    }

    // SECTION: CornerFillManager
    const CornerFillManager = {
        getManagedTriangles() {
            if (typeof Cube === 'undefined' || !Cube.all) return [];
            return Cube.all.filter(c => {
                if (!isPlaceholderCube(c)) return false;
                return normalizePlaceholderStage(c[PLACEHOLDER_PROP]) !== TRIANGLE_STATES.FINALIZED;
            });
        },

        getSelectedTriangles() {
            if (typeof Cube === 'undefined') return [];
            const selected = Cube.selected || (Cube.all ? Cube.all.filter(c => c.selected) : []);
            return selected.filter(c => isPlaceholderCube(c));
        },

        getTrianglesByFillColor(color) {
            return this.getManagedTriangles().filter(c => c[PLACEHOLDER_PROP].fillColor === color);
        },

        getGroupHolder(groupId) {
            if (!groupId || typeof Cube === 'undefined' || !Cube.all) return null;
            return Cube.all.find(c =>
                isPlaceholderCube(c) &&
                c[PLACEHOLDER_PROP].groupId === groupId &&
                c[PLACEHOLDER_PROP].isGroupHolder
            ) || null;
        },

        getOperationTriangles() {
            const selected = this.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            const result = new Map();
            selected.forEach(c => {
                const gid = c[PLACEHOLDER_PROP].groupId;
                if (gid) {
                    this.getGroupMembers(c).forEach(member => {
                        if (!member[PLACEHOLDER_PROP].isGroupHolder) result.set(member.uuid, member);
                    });
                } else {
                    result.set(c.uuid, c);
                }
            });
            return Array.from(result.values());
        },

        getGroupColor(groupId) {
            const holder = this.getGroupHolder(groupId);
            if (holder && holder[PLACEHOLDER_PROP].fillColor) return holder[PLACEHOLDER_PROP].fillColor;
            const member = this.getManagedTriangles().find(c =>
                c[PLACEHOLDER_PROP].groupId === groupId && !c[PLACEHOLDER_PROP].isGroupHolder
            );
            return member && member[PLACEHOLDER_PROP].fillColor || '#ffffff';
        },

        getFaceTexture(cube) {
            const face = cube && cube.faces && cube.faces.south;
            const data = cube && cube[PLACEHOLDER_PROP];
            const textureUuid = (face && face.texture) || (data && data.texture);
            if (!textureUuid || typeof Texture === 'undefined' || !Texture.all) return null;
            return Texture.all.find(t => t.uuid === textureUuid) || null;
        },

        collectCutJobs(cubes) {
            const jobs = [];
            const textures = [];
            (cubes || []).forEach(cube => {
                const face = cube.faces && cube.faces.south;
                const data = cube[PLACEHOLDER_PROP] || {};
                const texture = this.getFaceTexture(cube);
                const uv = face && face.uv;
                const uvW = uv && uv.length >= 4 ? Math.abs(uv[2] - uv[0]) : 0;
                const uvH = uv && uv.length >= 4 ? Math.abs(uv[3] - uv[1]) : 0;
                if (!face || !texture || !data.local2d || uvW <= UV_MIN_SIZE || uvH <= UV_MIN_SIZE) return;
                if (!textures.includes(texture)) textures.push(texture);
                jobs.push({ cube, texture });
            });
            return { jobs, textures };
        },

        selectSameFillColorFromSelection() {
            const selected = this.getSelectedTriangles();
            if (!selected.length) return;
            const colors = new Set(selected.map(c => c[PLACEHOLDER_PROP].fillColor));
            const toSelect = this.getManagedTriangles().filter(c => colors.has(c[PLACEHOLDER_PROP].fillColor));
            if (typeof unselectAllElements === 'function') unselectAllElements();
            toSelect.forEach(c => { if (typeof c.select === 'function') c.select({ shiftKey: true }); });
        },

        selectAllManaged() {
            const all = this.getManagedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!all.length) { Blockbench.showQuickMessage('没有可选择的补角占位面', 1200); return; }
            if (typeof unselectAllElements === 'function') unselectAllElements();
            all.forEach(c => { if (typeof c.select === 'function') c.select({ shiftKey: true }); });
            if (typeof updateSelection === 'function') updateSelection();
            Blockbench.showQuickMessage(`已选中 ${all.length} 个补角占位面`, 1200);
        },

        deselectAllManaged() {
            const selected = this.getSelectedTriangles();
            if (!selected.length) return;
            selected.forEach(c => { if (typeof c.unselect === 'function') c.unselect(); });
        },

        createGroupFromSelection() {
            this.createGroupFromCubes(this.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder));
        },

        createGroupFromCubes(cubes) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (cubes.length < 1) {
                Blockbench.showQuickMessage('请先选择补角面', 1600);
                return;
            }
            const groupColor = cubes[0][PLACEHOLDER_PROP].fillColor || '#ffffff';
            const colorSet = new Set(cubes.map(c => (c[PLACEHOLDER_PROP].fillColor || '#ffffff').toLowerCase()));
            const proceed = () => this._finalizeCreateGroup(cubes, groupColor);
            if (colorSet.size > 1 && typeof Blockbench !== 'undefined' && Blockbench.showMessageBox) {
                Blockbench.showMessageBox({
                    title: '同色组颜色统一',
                    message: `选中了 ${colorSet.size} 种颜色。创建分组将把所有成员统一为首个成员的颜色 ${groupColor}。确认继续？`,
                    buttons: ['继续', '取消']
                }, result => { if (result === 0) proceed(); });
                return;
            }
            proceed();
        },

        _finalizeCreateGroup(cubes, groupColor) {
            const groupId = PLUGIN_ID + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            Undo.initEdit({ elements: cubes, uv_mode: true });
            cubes.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                data.groupId = groupId;
                data.fillColor = groupColor;
                data.display = data.display || 'triangle_preview';
                updatePlaceholderPreview(c);
            });
            Undo.finishEdit('建立补角同色组', { elements: cubes, uv_mode: true });
            Blockbench.showQuickMessage(`已创建补角组，包含 ${cubes.length} 个成员`, 1500);
            refreshCornerFillPanels();
        },

        deleteGroup(groupId) {
            if (!groupId) return;
            const members = this.getManagedTriangles().filter(c =>
                c[PLACEHOLDER_PROP].groupId === groupId && !c[PLACEHOLDER_PROP].isGroupHolder
            );
            const holder = this.getGroupHolder(groupId);
            if (!members.length && !holder) return;
            const affected = [...members, ...(holder ? [holder] : [])];
            Undo.initEdit({ elements: affected, outliner: true });
            members.forEach(c => {
                c[PLACEHOLDER_PROP].groupId = null;
                c[PLACEHOLDER_PROP].sharedUV = null;
            });
            if (holder) {
                removePlaceholderPreview(holder);
                if (typeof holder.remove === 'function') holder.remove();
            }
            Undo.finishEdit('解散同色组', { elements: members, outliner: true });
            Blockbench.showQuickMessage(`已解散同色组（${members.length} 个成员）`, 1500);
            refreshCornerFillPanels();
        },

        mergeSelectedGroups() {
            const cubes = this.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (cubes.length < 2) {
                Blockbench.showQuickMessage('至少选中两个不同组的成员，或一个组成员+其他占位', 1800);
                return;
            }
            const gidList = Array.from(new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean)));
            if (gidList.length < 1) {
                Blockbench.showQuickMessage('选区中没有已分组的成员，无法合并', 1800);
                return;
            }
            const targetGid = gidList[0];
            const targetColor = this.getGroupColor(targetGid);
            const otherGids = gidList.slice(1);
            const otherHolders = otherGids.map(gid => this.getGroupHolder(gid)).filter(Boolean);
            Undo.initEdit({ elements: [...cubes, ...otherHolders], outliner: true, uv_mode: true });
            cubes.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                data.groupId = targetGid;
                data.fillColor = targetColor;
                data.sharedUV = null;
                const face = c.faces && c.faces.south;
                if (face) {
                    face.texture = null;
                    face.uv = [0, 0, 0, 0];
                    face.uv_size = [0, 0];
                }
                data.texture = null;
                data.stage = TRIANGLE_STATES.PLACEHOLDER;
                data.paintMode = PAINT_MODES.NONE;
                updatePlaceholderPreview(c);
            });
            otherHolders.forEach(h => {
                removePlaceholderPreview(h);
                if (typeof h.remove === 'function') h.remove();
            });
            Undo.finishEdit('合并同色组', { elements: cubes, outliner: true, uv_mode: true });
            Blockbench.showQuickMessage(`已合并到目标组（${cubes.length} 个成员，清除旧 UV）`, 1800);
            refreshCornerFillPanels();
        },

        mergeGroupsInto(targetGroupId, sourceCubes) {
            const targetMembers = getGroupMembersById(targetGroupId);
            const moving = (sourceCubes || []).filter(c =>
                isPlaceholderCube(c) &&
                !c[PLACEHOLDER_PROP].isGroupHolder &&
                c[PLACEHOLDER_PROP].groupId !== targetGroupId
            );
            if (!targetGroupId || !targetMembers.length || !moving.length) return;
            const affectedSourceIds = new Set(moving.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const sourceHolders = Array.from(affectedSourceIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);
            const targetColor = this.getGroupColor(targetGroupId);
            Undo.initEdit({ elements: [...moving, ...sourceHolders], outliner: true, uv_mode: true });
            moving.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                data.groupId = targetGroupId;
                data.fillColor = targetColor;
                data.sharedUV = null;
                const face = c.faces && c.faces.south;
                if (face) {
                    face.texture = null;
                    face.uv = [0, 0, 0, 0];
                    face.uv_size = [0, 0];
                }
                data.texture = null;
                data.stage = TRIANGLE_STATES.PLACEHOLDER;
                data.paintMode = PAINT_MODES.NONE;
                updatePlaceholderPreview(c);
            });
            sourceHolders.forEach(h => {
                removePlaceholderPreview(h);
                if (typeof h.remove === 'function') h.remove();
            });
            Undo.finishEdit('合并补角组', { elements: moving, outliner: true, uv_mode: true });
            refreshCornerFillPanels();
        },

        addSelectionToCurrentGroup() {
            const cubes = this.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (cubes.length < 2) {
                Blockbench.showQuickMessage('请选中一个已有组成员和要加入的补角面', 1800);
                return;
            }
            const anchor = cubes.find(c => c[PLACEHOLDER_PROP].groupId);
            if (!anchor) {
                Blockbench.showQuickMessage('选区中没有已有组成员', 1800);
                return;
            }
            const targetGroupId = anchor[PLACEHOLDER_PROP].groupId;
            const groupColor = this.getGroupColor(targetGroupId);
            Undo.initEdit({ elements: cubes, uv_mode: true });
            cubes.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                data.groupId = targetGroupId;
                data.fillColor = groupColor;
                data.sharedUV = null;
                const face = c.faces.south;
                face.texture = null;
                face.uv = [0, 0, 0, 0];
                face.uv_size = [0, 0];
                data.texture = null;
                data.display = 'triangle_preview';
                updatePlaceholderPreview(c);
            });
            Undo.finishEdit('加入补角同色组', { elements: cubes, uv_mode: true });
            refreshCornerFillPanels();
            Blockbench.showQuickMessage('已加入同色组并同步颜色', 1500);
        },

        removeFromGroup() {
            const cubes = this.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            const affectedGroupIds = new Set();
            cubes.forEach(c => {
                const gid = c[PLACEHOLDER_PROP].groupId;
                if (gid) affectedGroupIds.add(gid);
            });
            Undo.initEdit({ elements: cubes, outliner: true });
            cubes.forEach(c => {
                c[PLACEHOLDER_PROP].groupId = null;
                c[PLACEHOLDER_PROP].sharedUV = null;
            });
            affectedGroupIds.forEach(gid => {
                const remaining = this.getManagedTriangles().filter(
                    c => c[PLACEHOLDER_PROP].groupId === gid && !c[PLACEHOLDER_PROP].isGroupHolder
                );
                if (remaining.length === 0) {
                    const holder = (typeof Cube !== 'undefined' && Cube.all) ? Cube.all.find(c =>
                        isPlaceholderCube(c) && c[PLACEHOLDER_PROP].groupId === gid && c[PLACEHOLDER_PROP].isGroupHolder
                    ) : null;
                    if (holder) {
                        removePlaceholderPreview(holder);
                        holder.remove();
                    }
                }
            });
            Undo.finishEdit('移出分组', { elements: cubes, outliner: true });
        },

        getGroupMembers(cube) {
            const gid = cube && cube[PLACEHOLDER_PROP] && cube[PLACEHOLDER_PROP].groupId;
            if (!gid) return [cube];
            return this.getManagedTriangles().filter(c => c[PLACEHOLDER_PROP].groupId === gid);
        },

        getSelectionStageSummary(cubes) {
            const counts = new Map();
            (cubes || []).forEach(c => {
                const label = getPlaceholderStageLabel(c);
                counts.set(label, (counts.get(label) || 0) + 1);
            });
            return Array.from(counts.entries()).map(([label, count]) => `${label} ${count}`).join(' · ');
        },

        setSelectedFillColor(color) {
            const cubes = this.getOperationTriangles();
            if (!cubes.length) return;
            const affectedGroupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const holders = Array.from(affectedGroupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);
            const textures = [];
            const addTexture = tex => {
                if (tex && !textures.includes(tex)) textures.push(tex);
            };
            cubes.forEach(c => addTexture(this.getFaceTexture(c)));
            Undo.initEdit({ elements: [...cubes, ...holders], textures, uv_mode: true, bitmap: true });
            cubes.forEach(c => { c[PLACEHOLDER_PROP].fillColor = color; });
            holders.forEach(holder => { holder[PLACEHOLDER_PROP].fillColor = color; });
            const done = new Set();
            cubes.forEach(c => {
                const texture = this.getFaceTexture(c);
                const key = (c[PLACEHOLDER_PROP].groupId || c.uuid) + '_' + (texture && texture.uuid || '');
                if (done.has(key) || !texture) return;
                done.add(key);
                normalizePlaceholderStage(c[PLACEHOLDER_PROP]);
                if (c[PLACEHOLDER_PROP].paintMode === PAINT_MODES.TRIANGLE_CUT) {
                    this._drawTriangleOnTexture(c, texture);
                } else {
                    this._fillFaceUVRect(c, texture, color);
                }
            });
            cubes.forEach(c => {
                updatePlaceholderPreview(c);
                if (c[PLACEHOLDER_PROP].stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(c);
                applyPlaceholderDisplayState(c);
            });
            Undo.finishEdit('设置补角填充色', {
                elements: [...cubes, ...holders],
                textures,
                uv_mode: true,
                bitmap: true
            });
            refreshCornerFillPanels();
        },

        setSelectedPixelSize(px) {
            this.setPixelSizeForCubes(this.getOperationTriangles(), px);
        },

        setPixelSizeForCubes(cubes, px) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            px = Math.max(2, Math.min(256, parseInt(px) || 16));
            Undo.initEdit({ elements: cubes });
            cubes.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                const oldW = data.suggestedPixels.w, oldH = data.suggestedPixels.h;
                const aspect = oldW / oldH;
                if (aspect >= 1) {
                    data.suggestedPixels = { w: px, h: Math.max(2, Math.round(px / aspect)) };
                } else {
                    data.suggestedPixels = { h: px, w: Math.max(2, Math.round(px * aspect)) };
                }
            });
            Undo.finishEdit('设置补角像素大小', { elements: cubes });
            refreshCornerFillPanels();
        },

        allocateUVForSelection() {
            const cubes = this.getOperationTriangles();
            if (!cubes.length) return;
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }

            const buckets = new Map();
            cubes.forEach(c => {
                const data = c[PLACEHOLDER_PROP];
                const key = data.groupId || c.uuid;
                if (!buckets.has(key)) buckets.set(key, { id: key, groupId: data.groupId || null, cubes: [] });
                buckets.get(key).cubes.push(c);
            });

            const holderCubes = [];
            const existingHolders = Array.from(buckets.values())
                .map(bucket => bucket.groupId ? this.getGroupHolder(bucket.groupId) : null)
                .filter(Boolean);
            Undo.initEdit({ elements: [...cubes, ...existingHolders], textures: [texture], outliner: true, uv_mode: true, bitmap: true });
            try {
                const occupied = UVManager.getOccupiedRects({ textureUuid: texture.uuid });

                for (const [, bucket] of buckets) {
                    const groupCubes = bucket.cubes;
                    const groupId = bucket.groupId;
                    const maxW = Math.max(...groupCubes.map(c => c[PLACEHOLDER_PROP].suggestedPixels.w));
                    const maxH = Math.max(...groupCubes.map(c => c[PLACEHOLDER_PROP].suggestedPixels.h));
                    const fillColor = groupCubes[0][PLACEHOLDER_PROP].fillColor || '#ffffff';
                    let holderCube = groupId ? this.getGroupHolder(groupId) : null;
                    let plan = null;

                    if (holderCube && holderCube.faces && holderCube.faces.south && holderCube.faces.south.texture) {
                        const face = holderCube.faces.south;
                        const uv = face.uv || [0, 0, 0, 0];
                        const uvMinX = Math.min(uv[0], uv[2]);
                        const uvMinY = Math.min(uv[1], uv[3]);
                        const uvW = Math.abs(uv[2] - uv[0]);
                        const uvH = Math.abs(uv[3] - uv[1]);
                        const projW = texture.uv_width || (Project && Project.texture_width) || 16;
                        const projH = texture.uv_height || (Project && Project.texture_height) || 16;
                        const ppuX = (texture.width || 64) / projW;
                        const ppuY = (texture.height || 64) / projH;
                        if (face.texture === texture.uuid && uvW > UV_MIN_SIZE && uvH > UV_MIN_SIZE &&
                            Math.round(uvW * ppuX) >= maxW && Math.round(uvH * ppuY) >= maxH) {
                            plan = {
                                u: uvMinX,
                                v: uvMinY,
                                uv_w: uvW,
                                uv_h: uvH,
                                px_x: Math.floor(uvMinX * ppuX),
                                px_y: Math.floor(uvMinY * ppuY),
                                px_w: Math.max(1, Math.round(uvW * ppuX)),
                                px_h: Math.max(1, Math.round(uvH * ppuY)),
                                PPU_X: ppuX,
                                PPU_Y: ppuY
                            };
                        }
                    }

                    if (!plan) {
                        plan = planUVSpace(maxW, maxH, texture, occupied);
                        if (plan.expand) {
                            const built = buildFinalCanvas(texture, plan);
                            commitTexture(texture, built.canvas, plan);
                        }
                        occupied.push({ x: plan.u, y: plan.v, w: plan.uv_w, h: plan.uv_h });
                    }

                    if (groupId && !holderCube) {
                        holderCube = new Cube({
                            name: `group_holder_${fillColor.replace('#', '')}`,
                            from: [0, 0, 0], to: [0.001, 0.001, 0.001],
                            autouv: 0, visibility: false
                        });
                        holderCube[PLACEHOLDER_PROP] = {
                            kind: 'corner_placeholder',
                            stage: TRIANGLE_STATES.UV_ASSIGNED,
                            display: 'rectangle_edit',
                            mode: 'holder',
                            fillColor: fillColor,
                            groupId: groupId,
                            isGroupHolder: true,
                            texture: texture.uuid,
                            points: [], localPoints: [],
                            suggestedPixels: { w: maxW, h: maxH },
                            local2d: null
                        };
                        holderCube.init();
                        holderCube.visibility = false;
                        if (holderCube.mesh) holderCube.mesh.visible = false;
                        holderCubes.push(holderCube);
                    }

                    if (holderCube) {
                        holderCube[PLACEHOLDER_PROP].fillColor = fillColor;
                        holderCube[PLACEHOLDER_PROP].texture = texture.uuid;
                        holderCube[PLACEHOLDER_PROP].suggestedPixels = { w: maxW, h: maxH };
                        for (const fname in holderCube.faces) {
                            const f = holderCube.faces[fname];
                            if (fname === 'south') {
                                f.texture = texture.uuid;
                                f.uv = [plan.u, plan.v, plan.u + plan.uv_w, plan.v + plan.uv_h];
                                f.uv_size = [plan.uv_w, plan.uv_h];
                            } else { f.texture = null; f.uv = [0, 0, 0, 0]; }
                        }
                    }

                    groupCubes.forEach(c => {
                        const data = c[PLACEHOLDER_PROP];
                        const face = c.faces.south;
                        face.texture = texture.uuid;
                        face.uv = [plan.u, plan.v, plan.u + plan.uv_w, plan.v + plan.uv_h];
                        face.uv_size = [plan.uv_w, plan.uv_h];
                        data.texture = texture.uuid;
                        data.stage = TRIANGLE_STATES.UV_ASSIGNED;
                        data.sharedUV = groupId || c.uuid;
                        data.display = 'triangle_preview';
                        data.showRectangle = false;
                        updatePlaceholderPreview(c);
                        applyPlaceholderDisplayState(c);
                    });
                    this._fillUVRect(plan, texture, fillColor);
                }

                if (Canvas && Canvas.updateAll) Canvas.updateAll();
                if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                Undo.finishEdit('分配 UV', {
                    elements: [...cubes, ...existingHolders, ...holderCubes],
                    textures: [texture], outliner: true, uv_mode: true, bitmap: true
                });
                selectPlaceholdersByUuid(cubes.map(c => c.uuid));
                refreshCornerFillPanels();
            } catch (err) {
                console.error('[corner_fill] allocateUV failed', err);
                try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                Blockbench.showQuickMessage('UV 分配失败: ' + (err.message || err), 3000);
            }
        },

        getUVRect(cube) {
            const face = cube && cube.faces && cube.faces.south;
            if (!face || !face.uv || face.uv.length < 4 || !face.texture) return null;
            return {
                u: Math.min(face.uv[0], face.uv[2]),
                v: Math.min(face.uv[1], face.uv[3]),
                w: Math.abs(face.uv[2] - face.uv[0]),
                h: Math.abs(face.uv[3] - face.uv[1]),
                textureUuid: face.texture
            };
        },

        applyUVRectForCubes(cubes, rect, options) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }
            rect = {
                x: Math.max(0, parseFloat(rect.x)),
                y: Math.max(0, parseFloat(rect.y)),
                w: Math.max(UV_MIN_SIZE, parseFloat(rect.w)),
                h: Math.max(UV_MIN_SIZE, parseFloat(rect.h))
            };
            if ([rect.x, rect.y, rect.w, rect.h].some(v => !Number.isFinite(v))) {
                Blockbench.showQuickMessage('UV 数值无效', 1400);
                return;
            }
            const ignored = new Set(cubes.map(c => c.uuid));
            const groupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const completeGroupIds = new Set();
            groupIds.forEach(gid => {
                const members = getGroupMembersById(gid);
                if (!members.length || members.every(member => cubes.includes(member))) completeGroupIds.add(gid);
            });
            completeGroupIds.forEach(gid => {
                const holder = this.getGroupHolder(gid);
                if (holder) ignored.add(holder.uuid);
            });
            const run = finalRect => {
                ensureTextureBounds(texture, finalRect.x + finalRect.w, finalRect.y + finalRect.h);
                const holders = Array.from(completeGroupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);
                Undo.initEdit({ elements: [...cubes, ...holders], textures: [texture], uv_mode: true, bitmap: true });
                try {
                    cubes.forEach(c => this._applyUVRectToPlaceholder(c, finalRect, texture, options));
                    holders.forEach(holder => this._applyHolderUV(holder, finalRect, texture));
                    if (Canvas && Canvas.updateAll) Canvas.updateAll();
                    if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                    Undo.finishEdit('调整补角 UV', { elements: [...cubes, ...holders], textures: [texture], uv_mode: true, bitmap: true });
                    selectPlaceholdersByUuid(cubes.map(c => c.uuid));
                    refreshCornerFillPanels();
                    this.promptRedrawAfterUVChange(cubes, texture, options);
                } catch (err) {
                    console.error('[corner_fill] applyUVRectForCubes failed', err);
                    try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                    Blockbench.showQuickMessage('UV 调整失败: ' + (err.message || err), 3000);
                }
            };
            UVManager.resolveConflict(rect, {
                texture,
                textureUuid: texture.uuid,
                ignoreUuids: Array.from(ignored)
            }, run);
        },

        allocateUVForCubes(cubes) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }
            const maxW = Math.max(...cubes.map(c => c[PLACEHOLDER_PROP].suggestedPixels.w));
            const maxH = Math.max(...cubes.map(c => c[PLACEHOLDER_PROP].suggestedPixels.h));
            const plan = planUVSpace(maxW, maxH, texture, []);
            if (plan.expand) {
                const built = buildFinalCanvas(texture, plan);
                commitTexture(texture, built.canvas, plan);
            }
            this.applyUVRectForCubes(cubes, {
                x: plan.u,
                y: plan.v,
                w: plan.uv_w,
                h: plan.uv_h
            }, { skipRedrawPrompt: false });
        },

        _applyUVRectToPlaceholder(cube, rect, texture, options) {
            const face = cube.faces && cube.faces.south;
            if (!face) return;
            face.texture = texture.uuid;
            face.uv = [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h];
            face.uv_size = [rect.w, rect.h];
            const data = cube[PLACEHOLDER_PROP];
            data.texture = texture.uuid;
            data.sharedUV = data.groupId || cube.uuid;
            data.stage = normalizePlaceholderStage(data) === TRIANGLE_STATES.PLACEHOLDER ? TRIANGLE_STATES.UV_ASSIGNED : data.stage;
            if (options && options.keepPaintState === false) {
                data.stage = TRIANGLE_STATES.UV_ASSIGNED;
                data.paintMode = PAINT_MODES.NONE;
            }
            updatePlaceholderPreview(cube);
            if (data.stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(cube);
            applyPlaceholderDisplayState(cube);
        },

        _applyHolderUV(holder, rect, texture) {
            if (!holder || !holder.faces) return;
            holder[PLACEHOLDER_PROP].texture = texture.uuid;
            const face = holder.faces.south;
            face.texture = texture.uuid;
            face.uv = [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h];
            face.uv_size = [rect.w, rect.h];
        },

        promptRedrawAfterUVChange(cubes, texture, options) {
            if (options && options.skipRedrawPrompt) return;
            const paintable = (cubes || []).filter(c => {
                const mode = c[PLACEHOLDER_PROP] && c[PLACEHOLDER_PROP].paintMode;
                return mode === PAINT_MODES.SOLID || mode === PAINT_MODES.TRIANGLE_CUT;
            });
            if (!paintable.length) return;
            Blockbench.showMessageBox({
                title: 'UV 已改变',
                message: '当前选区已有插件生成的绘制内容。',
                buttons: ['重绘', '保留旧像素', '忽略']
            }, result => {
                if (result === 0) {
                    Undo.initEdit({ elements: paintable, textures: [texture], uv_mode: true, bitmap: true });
                    const done = new Set();
                    paintable.forEach(c => {
                        const data = c[PLACEHOLDER_PROP];
                        const key = (data.groupId || c.uuid) + '_' + texture.uuid;
                        if (done.has(key)) return;
                        done.add(key);
                        if (data.paintMode === PAINT_MODES.TRIANGLE_CUT) this._drawTriangleOnTexture(c, texture);
                        else this._fillFaceUVRect(c, texture, data.fillColor || '#ffffff');
                        data.stage = TRIANGLE_STATES.PAINTED;
                    });
                    Undo.finishEdit('重绘补角 UV 内容', { elements: paintable, textures: [texture], uv_mode: true, bitmap: true });
                } else if (result === 1) {
                    Undo.initEdit({ elements: paintable, uv_mode: true });
                    paintable.forEach(c => {
                        const data = c[PLACEHOLDER_PROP];
                        data.stage = TRIANGLE_STATES.UV_ASSIGNED;
                        data.paintMode = PAINT_MODES.NONE;
                        updatePlaceholderPreview(c);
                    });
                    Undo.finishEdit('保留旧像素并降级补角状态', { elements: paintable, uv_mode: true });
                }
                refreshCornerFillPanels();
            });
        },

        deallocateUVForSelection() {
            const cubes = this.getOperationTriangles();
            if (!cubes.length) return;
            this.deallocateUVForCubes(cubes);
        },

        deallocateUVForCubes(cubes) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            const affectedGroupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const holders = Array.from(affectedGroupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);
            Undo.initEdit({ elements: [...cubes, ...holders], uv_mode: true, outliner: true });
            cubes.forEach(c => {
                const face = c.faces.south;
                face.texture = null;
                face.uv = [0, 0, 0, 0];
                face.uv_size = [0, 0];
                const data = c[PLACEHOLDER_PROP];
                data.texture = null;
                data.sharedUV = null;
                data.stage = TRIANGLE_STATES.PLACEHOLDER;
                data.paintMode = PAINT_MODES.NONE;
                data.display = 'triangle_preview';
                data.showRectangle = false;
                removeFinalizePreview(c);
                updatePlaceholderPreview(c);
                applyPlaceholderDisplayState(c);
            });
            holders.forEach(holder => {
                const face = holder.faces.south;
                face.texture = null;
                face.uv = [0, 0, 0, 0];
                face.uv_size = [0, 0];
                holder[PLACEHOLDER_PROP].texture = null;
            });
            if (Canvas && Canvas.updateAll) Canvas.updateAll();
            if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
            Undo.finishEdit('释放补角 UV', { elements: [...cubes, ...holders], uv_mode: true, outliner: true });
            selectPlaceholdersByUuid(cubes.map(c => c.uuid));
            refreshCornerFillPanels();
        },

        paintSolidFillForSelection() {
            const cubes = this.getOperationTriangles();
            if (!cubes.length) return;
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }

            const unallocated = cubes.filter(c => !c.faces.south.texture);
            if (unallocated.length) {
                this.allocateUVForSelection();
            }

            Undo.initEdit({ elements: cubes, textures: [texture], outliner: true, uv_mode: true, bitmap: true });
            try {
                const done = new Set();
                cubes.forEach(c => {
                    const face = c.faces.south;
                    if (!face.texture) return;
                    const data = c[PLACEHOLDER_PROP];
                    const key = data.groupId || c.uuid;
                    if (!done.has(key)) {
                        this._fillFaceUVRect(c, texture, data.fillColor || '#ffffff');
                        done.add(key);
                    }
                    data.stage = TRIANGLE_STATES.PAINTED;
                    data.paintMode = PAINT_MODES.SOLID;
                    data.showRectangle = false;
                    data.display = 'triangle_preview';
                    removeFinalizePreview(c);
                    updatePlaceholderPreview(c);
                    applyPlaceholderDisplayState(c);
                });
                if (Canvas && Canvas.updateAll) Canvas.updateAll();
                if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                Undo.finishEdit('应用纯色', { elements: cubes, textures: [texture], outliner: true, uv_mode: true, bitmap: true });
                selectPlaceholdersByUuid(cubes.map(c => c.uuid));
                refreshCornerFillPanels();
                Blockbench.showQuickMessage(`已应用纯色 ${cubes.length} 个补角面`, 1800);
            } catch (err) {
                console.error('[corner_fill] paintSolidFill failed', err);
                try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                Blockbench.showQuickMessage('应用纯色失败: ' + (err.message || err), 3000);
            }
        },

        applySharedRightTriangleSelection(overrideSize) {
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) {
                Blockbench.showQuickMessage('请先选择补角占位面', 1800);
                return;
            }
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }

            const size = Math.max(2, parseInt(overrideSize || settings.sharedRightTriangleSize) || 16);
            // Bucket placeholders by fill color so each color can share one atlas patch.
            const byColor = new Map();
            cubes.forEach(c => {
                const color = (c[PLACEHOLDER_PROP].fillColor || '#ffffff').toLowerCase();
                if (!byColor.has(color)) byColor.set(color, []);
                byColor.get(color).push(c);
            });

            const affectedGroupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const holders = Array.from(affectedGroupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);

            Undo.initEdit({
                elements: [...cubes, ...holders],
                textures: [texture],
                outliner: true, uv_mode: true, bitmap: true
            });
            const createdCubes = [];
            try {
                // Allocate one atlas patch per color and avoid overlaps within this batch.
                const patchByColor = new Map();
                const sessionOccupied = [];
                for (const [color] of byColor) {
                    const patch = drawSharedRightTrianglePatch(texture, color, size, sessionOccupied);
                    if (!patch) throw new Error(`无法为颜色 ${color} 分配 atlas patch`);
                    patchByColor.set(color, patch);
                    sessionOccupied.push({ x: patch.u, y: patch.v, w: patch.uv_w, h: patch.uv_h });
                }

                for (const [color, colorCubes] of byColor) {
                    const patch = patchByColor.get(color);
                    for (const placeholder of colorCubes) {
                        const data = placeholder[PLACEHOLDER_PROP];
                        if (!data.localPoints || data.localPoints.length !== 3) continue;
                        const parentGroup = getElementParentGroup(placeholder);
                        // localPoints are already stored in parent property space.
                        const localV = data.localPoints.map(lp => new THREE.Vector3(
                            lp[0] + placeholder.origin[0],
                            lp[1] + placeholder.origin[1],
                            lp[2] + placeholder.origin[2]
                        ));
                        const split = splitTriangleAtAltitude(localV);
                        if (!split) continue;
                        const { A, B, C, F, normal } = split;

                        // Cube 1: (F, A, C)
                        const c1 = buildSharedRightTriangleCube(F, A, C, normal, patch, parentGroup, 'corner_rt_AFC');
                        if (c1) createdCubes.push(markSharedRightTriangleResult(c1, placeholder, color, patch));
                        // Cube 2: (F, B, C)
                        const c2 = buildSharedRightTriangleCube(F, B, C, normal, patch, parentGroup, 'corner_rt_FBC');
                        if (c2) createdCubes.push(markSharedRightTriangleResult(c2, placeholder, color, patch));
                    }
                }

                // 3. 鍒犻櫎鍘熷崰浣嶉潰鍜屽叧鑱?holder
                cubes.forEach(c => {
                    removePlaceholderPreview(c);
                    removeFinalizePreview(c);
                    setPlaceholderStage(c, TRIANGLE_STATES.FINALIZED);
                    if (typeof c.remove === 'function') c.remove();
                });
                holders.forEach(h => {
                    removePlaceholderPreview(h);
                    removeFinalizePreview(h);
                    setPlaceholderStage(h, TRIANGLE_STATES.FINALIZED);
                    if (typeof h.remove === 'function') h.remove();
                });

                if (Canvas && Canvas.updateAll) Canvas.updateAll();
                if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                Undo.finishEdit('应用共享右三角最终化', {
                    elements: [...cubes, ...holders, ...createdCubes],
                    textures: [texture],
                    outliner: true, uv_mode: true, bitmap: true
                });
                refreshCornerFillPanels();
                Blockbench.showQuickMessage(`已最终化 ${cubes.length} 个补角为 ${createdCubes.length} 个 cube，${patchByColor.size} 种颜色共享 UV`, 2600);
            } catch (err) {
                console.error('[corner_fill] applySharedRightTriangle failed', err);
                try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                Blockbench.showQuickMessage('共享右三角最终化失败: ' + (err.message || err), 3000);
            }
        },

        applyTripleCubeSelection(overrideSize) {
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) {
                Blockbench.showQuickMessage('请先选择补角占位面', 1800);
                return;
            }
            const texture = getActiveTexture();
            if (!texture) { Blockbench.showQuickMessage('请先创建或选择一张贴图', 2000); return; }

            const targetPx = Math.max(4, parseInt(overrideSize || settings.sharedRightTriangleSize) || 16);
            const affectedGroupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const holders = Array.from(affectedGroupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);

            Undo.initEdit({
                elements: [...cubes, ...holders],
                textures: [texture],
                outliner: true, uv_mode: true, bitmap: true
            });
            const createdCubes = [];
            const layoutSummaries = [];
            try {
                const sessionOccupied = [];
                for (const placeholder of cubes) {
                    const data = placeholder[PLACEHOLDER_PROP];
                    if (!data.localPoints || data.localPoints.length !== 3) continue;
                    const parentGroup = getElementParentGroup(placeholder);
                    const color = (data.fillColor || '#ffffff').toLowerCase();

                    const worldPoints3d = data.localPoints.map(lp => new THREE.Vector3(
                        lp[0] + placeholder.origin[0],
                        lp[1] + placeholder.origin[1],
                        lp[2] + placeholder.origin[2]
                    ));
                    const solved = solveTrianglePlacement(worldPoints3d);
                    if (!solved) continue;

                    const V2 = [solved.p0, solved.p1, solved.p2];
                    const layout = TripleCube.buildLayout(V2, targetPx, resolveTripleCubeOpts());
                    if (!layout || !layout.rects.length) continue;

                    // ps in plane units; pxPerUnit = targetPx / longest edge length on the OBB
                    // simplifies to pxPerUnit = 1 / ps after build3c; rects[0].W/H ≈ ps × nx/ny.
                    const ps = layout.meta.ps;
                    const pxPerUnit = 1 / Math.max(ps, 1e-6);
                    const sampler = buildPatternSampler(placeholder);

                    layoutSummaries.push({ rects: layout.rects.length, decisions: layout.decisions });
                    for (let ri = 0; ri < layout.rects.length; ri++) {
                        const rect = layout.rects[ri];
                        const patch = drawTripleCubeRectPatch(texture, color, rect, pxPerUnit, sessionOccupied, sampler);
                        if (!patch) continue;
                        sessionOccupied.push({ x: patch.u, y: patch.v, w: patch.uv_w, h: patch.uv_h });
                        const c = buildTripleCubeFromRect2D(rect, solved, placeholder, patch, parentGroup,
                            ri === 0 ? 'corner_main_3c' : (ri <= 2 ? 'corner_strip_3c' : 'corner_cap_3c'));
                        if (c) createdCubes.push(c);
                    }
                }

                // Remove originals + holders
                cubes.forEach(c => {
                    removePlaceholderPreview(c);
                    removeFinalizePreview(c);
                    setPlaceholderStage(c, TRIANGLE_STATES.FINALIZED);
                    if (typeof c.remove === 'function') c.remove();
                });
                holders.forEach(h => {
                    removePlaceholderPreview(h);
                    removeFinalizePreview(h);
                    setPlaceholderStage(h, TRIANGLE_STATES.FINALIZED);
                    if (typeof h.remove === 'function') h.remove();
                });

                if (Canvas && Canvas.updateAll) Canvas.updateAll();
                if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                Undo.finishEdit('应用 3-cube 最终化', {
                    elements: [...cubes, ...holders, ...createdCubes],
                    textures: [texture],
                    outliner: true, uv_mode: true, bitmap: true
                });
                refreshCornerFillPanels();
                const capCount = layoutSummaries.reduce((n, s) => n + s.decisions.filter(d => d.added).length, 0);
                Blockbench.showQuickMessage(
                    `已最终化 ${cubes.length} 个补角为 ${createdCubes.length} 个 cube` +
                    (capCount ? ` (含 ${capCount} 个角 cap)` : ''),
                    2600
                );
            } catch (err) {
                console.error('[corner_fill] applyTripleCube failed', err);
                try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                Blockbench.showQuickMessage('3-cube 最终化失败: ' + (err.message || err), 3000);
            }
        },

        _fillUVRect(plan, texture, fillColor) {
            if (!plan || !texture) return;
            const srcCanvas = getSafeTextureCanvas(texture, false);
            const finalCanvas = document.createElement('canvas');
            finalCanvas.width = texture.width || (srcCanvas && srcCanvas.width) || 64;
            finalCanvas.height = texture.height || (srcCanvas && srcCanvas.height) || 64;
            const ctx = finalCanvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            if (srcCanvas) ctx.drawImage(srcCanvas, 0, 0);
            ctx.fillStyle = fillColor || '#ffffff';
            ctx.fillRect(plan.px_x, plan.px_y, plan.px_w, plan.px_h);
            textureCanvasCache.delete(texture.uuid);
            textureCanvasCache.set(texture.uuid, finalCanvas);
            texture.fromDataURL(finalCanvas.toDataURL('image/png'));
        },

        _fillFaceUVRect(cube, texture, fillColor) {
            const face = cube && cube.faces && cube.faces.south;
            if (!face || !texture || !face.texture) return;
            const projW = texture.uv_width || (Project && Project.texture_width) || 16;
            const projH = texture.uv_height || (Project && Project.texture_height) || 16;
            const ppuX = (texture.width || 64) / projW;
            const ppuY = (texture.height || 64) / projH;
            const uv = face.uv || [0, 0, 0, 0];
            const uvMinX = Math.min(uv[0], uv[2]);
            const uvMinY = Math.min(uv[1], uv[3]);
            const uvW = Math.abs(uv[2] - uv[0]);
            const uvH = Math.abs(uv[3] - uv[1]);
            this._fillUVRect({
                px_x: Math.floor(uvMinX * ppuX),
                px_y: Math.floor(uvMinY * ppuY),
                px_w: Math.max(1, Math.round(uvW * ppuX)),
                px_h: Math.max(1, Math.round(uvH * ppuY))
            }, texture, fillColor);
        },

        _drawTriangleOnTexture(cube, texture) {
            const data = cube[PLACEHOLDER_PROP];
            const face = cube.faces.south;
            const local2d = data.local2d;
            const fillColor = data.fillColor || '#ffffff';
            if (!face || !texture || !local2d) throw new Error('占位面缺少可切割的 UV 或三角数据');

            const projW = texture.uv_width || (Project && Project.texture_width) || 16;
            const projH = texture.uv_height || (Project && Project.texture_height) || 16;
            const ppuX = (texture.width || 64) / projW;
            const ppuY = (texture.height || 64) / projH;

            const uvMinX = Math.min(face.uv[0], face.uv[2]);
            const uvMinY = Math.min(face.uv[1], face.uv[3]);
            const uvW = Math.abs(face.uv[2] - face.uv[0]);
            const uvH = Math.abs(face.uv[3] - face.uv[1]);

            const pxX = Math.floor(uvMinX * ppuX);
            const pxY = Math.floor(uvMinY * ppuY);
            const pxW = Math.max(1, Math.round(uvW * ppuX));
            const pxH = Math.max(1, Math.round(uvH * ppuY));

            const srcCanvas = getSafeTextureCanvas(texture, true);
            if (!srcCanvas) throw new Error('无法读取贴图画布');
            const finalCanvas = document.createElement('canvas');
            finalCanvas.width = texture.width || srcCanvas.width;
            finalCanvas.height = texture.height || srcCanvas.height;
            const ctx = finalCanvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(srcCanvas, 0, 0);
            ctx.clearRect(pxX, pxY, pxW, pxH);

            const scaleX = pxW / (local2d.maxX - local2d.minX);
            const scaleY = pxH / (local2d.maxY - local2d.minY);
            const t0 = { x: pxX + (local2d.p0.x - local2d.minX) * scaleX, y: pxY + (local2d.maxY - local2d.p0.y) * scaleY };
            const t1 = { x: pxX + (local2d.p1.x - local2d.minX) * scaleX, y: pxY + (local2d.maxY - local2d.p1.y) * scaleY };
            const t2 = { x: pxX + (local2d.p2.x - local2d.minX) * scaleX, y: pxY + (local2d.maxY - local2d.p2.y) * scaleY };

            ctx.save();
            ctx.beginPath();
            ctx.moveTo(t0.x, t0.y); ctx.lineTo(t1.x, t1.y); ctx.lineTo(t2.x, t2.y);
            ctx.closePath(); ctx.clip();
            ctx.fillStyle = fillColor;
            ctx.fillRect(pxX, pxY, pxW, pxH);
            ctx.restore();

            const imgData = ctx.getImageData(pxX, pxY, pxW, pxH);
            for (let i = 3; i < imgData.data.length; i += 4) {
                imgData.data[i] = imgData.data[i] > ALPHA_THRESHOLD ? 255 : 0;
            }
            ctx.putImageData(imgData, pxX, pxY);

            textureCanvasCache.delete(texture.uuid);
            textureCanvasCache.set(texture.uuid, finalCanvas);
            texture.fromDataURL(finalCanvas.toDataURL('image/png'));
        },

        cutPlaceholderSelection() {
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) {
                Blockbench.showQuickMessage('请先选择补角占位面', 1800);
                return;
            }
            const targetUuids = cubes.map(c => c.uuid);

            let { jobs, textures } = this.collectCutJobs(cubes);
            if (!jobs.length) {
                this.allocateUVForSelection();
                ({ jobs, textures } = this.collectCutJobs(cubes));
            }

            if (!jobs.length) {
                Blockbench.showQuickMessage('选中的占位面没有可切割的 UV，请先分配 UV', 2200);
                return;
            }

            Undo.initEdit({ elements: cubes, textures, uv_mode: true, bitmap: true });
            try {
                jobs.forEach(({ cube, texture }) => {
                    this._drawTriangleOnTexture(cube, texture);
                    const data = cube[PLACEHOLDER_PROP];
                    data.stage = TRIANGLE_STATES.PAINTED;
                    data.paintMode = PAINT_MODES.TRIANGLE_CUT;
                    data.showRectangle = false;
                    data.display = 'triangle_preview';
                    removeFinalizePreview(cube);
                    updatePlaceholderPreview(cube);
                    applyPlaceholderDisplayState(cube);
                });
                if (typeof UVEditor !== 'undefined' && UVEditor.loadData) UVEditor.loadData();
                if (Canvas && Canvas.updateAll) Canvas.updateAll();
                Undo.finishEdit('应用补角切割', { elements: cubes, textures, uv_mode: true, bitmap: true });
                selectPlaceholdersByUuid(targetUuids);
                refreshCornerFillPanels();
                Blockbench.showQuickMessage(`已切割 ${jobs.length}/${cubes.length} 个占位面，并保留占位体系`, 1800);
            } catch (err) {
                console.error('[corner_fill] cut selection failed', err);
                try { Undo.cancelEdit(); } catch (e) { console.warn('[corner_fill]', e); }
                Blockbench.showQuickMessage('切割失败: ' + (err.message || err), 3000);
            }
        },

        refreshManagedPreviews() {
            this.getManagedTriangles().forEach(c => updatePlaceholderPreview(c));
        },

        previewFinalizeSelection() {
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) {
                Blockbench.showQuickMessage('请先选择补角占位面', 1800);
                return;
            }
            Undo.initEdit({ elements: cubes });
            let count = 0;
            cubes.forEach(cube => {
                const data = cube[PLACEHOLDER_PROP];
                data.stageBeforeFinalizePreview = normalizePlaceholderStage(data);
                data.stage = TRIANGLE_STATES.FINALIZE_PREVIEW;
                data.display = 'triangle_preview';
                data.showRectangle = false;
                updatePlaceholderPreview(cube);
                applyPlaceholderDisplayState(cube);
                if (updateFinalizePreview(cube)) count++;
            });
            if (Canvas && Canvas.updateAll) Canvas.updateAll();
            Undo.finishEdit('预览补角最终化', { elements: cubes });
            selectPlaceholdersByUuid(cubes.map(c => c.uuid));
            refreshCornerFillPanels();
            Blockbench.showQuickMessage(`已预览 ${count}/${cubes.length} 个补角的最终拆分`, 1800);
        },

        cancelFinalizePreviewSelection() {
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            Undo.initEdit({ elements: cubes });
            cubes.forEach(cube => {
                const data = cube[PLACEHOLDER_PROP];
                data.stage = data.stageBeforeFinalizePreview || (data.texture ? TRIANGLE_STATES.UV_ASSIGNED : TRIANGLE_STATES.PLACEHOLDER);
                delete data.stageBeforeFinalizePreview;
                removeFinalizePreview(cube);
                updatePlaceholderPreview(cube);
                applyPlaceholderDisplayState(cube);
            });
            if (Canvas && Canvas.updateAll) Canvas.updateAll();
            Undo.finishEdit('取消补角最终化预览', { elements: cubes });
            selectPlaceholdersByUuid(cubes.map(c => c.uuid));
            refreshCornerFillPanels();
        },

        confirmFinalizeSelection(overrideSize) {
            exitVertexEditMode();
            const cubes = this.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) {
                Blockbench.showQuickMessage('请先选择补角占位面', 1800);
                return;
            }
            if (settings.finalizeStrategy === 'triple_cube') {
                this.applyTripleCubeSelection(overrideSize);
            } else {
                this.applySharedRightTriangleSelection(overrideSize);
            }
        },

        toggleFinalizePreviewForCubes(cubes, enabled) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            selectCubes(cubes, { replace: true });
            if (enabled) this.previewFinalizeSelection();
            else this.cancelFinalizePreviewSelection();
        },

        deletePlaceholders(cubes) {
            cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
            if (!cubes.length) return;
            if (vertexEditState && cubes.includes(vertexEditState.cube)) exitVertexEditMode();
            const groupIds = new Set(cubes.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean));
            const holders = Array.from(groupIds).map(gid => this.getGroupHolder(gid)).filter(Boolean);
            Undo.initEdit({ elements: [...cubes, ...holders], outliner: true, selection: true });
            cubes.forEach(c => {
                removePlaceholderPreview(c);
                removeFinalizePreview(c);
                setPlaceholderStage(c, TRIANGLE_STATES.FINALIZED);
                if (typeof c.remove === 'function') c.remove();
            });
            groupIds.forEach(gid => {
                const remaining = this.getManagedTriangles().filter(c =>
                    c[PLACEHOLDER_PROP].groupId === gid &&
                    !c[PLACEHOLDER_PROP].isGroupHolder &&
                    !cubes.includes(c)
                );
                if (!remaining.length) {
                    const holder = this.getGroupHolder(gid);
                    if (holder) {
                        removePlaceholderPreview(holder);
                        removeFinalizePreview(holder);
                        if (typeof holder.remove === 'function') holder.remove();
                    }
                }
            });
            Undo.finishEdit('删除补角占位面', { elements: [...cubes, ...holders], outliner: true, selection: true });
            refreshCornerFillPanels();
        },

        onCubeDeleted(uuid) {
            const mesh = placeholderPreviewMeshes.get(uuid);
            if (mesh) {
                disposeMeshGroup(mesh);
                placeholderPreviewMeshes.delete(uuid);
            }
            const finalizeMesh = finalizePreviewMeshes.get(uuid);
            if (finalizeMesh) {
                disposeMeshGroup(finalizeMesh);
                finalizePreviewMeshes.delete(uuid);
            }
        },

        dispose() {
            placeholderPreviewMeshes.forEach(mesh => disposeMeshGroup(mesh));
            placeholderPreviewMeshes.clear();
            clearFinalizePreviews();
            if (typeof Cube !== 'undefined' && Cube.all) {
                Cube.all.forEach(cube => {
                    if (isPlaceholderCube(cube)) showPlaceholderBaseMesh(cube);
                });
            }
        }
    };

    function syncProjectAfterUndo() {
        try {
            textureCanvasCache.clear();
            if (Texture && Texture.selected && Texture.selected.uv_height) {
                if (Project.texture_height !== Texture.selected.uv_height) Project.texture_height = Texture.selected.uv_height;
                if (Project.texture_width !== Texture.selected.uv_width) Project.texture_width = Texture.selected.uv_width;
            }
            if (typeof UVEditor !== 'undefined' && UVEditor.vue && UVEditor.vue.updateSize) UVEditor.vue.updateSize();
            if (Canvas && Canvas.updateAll) Canvas.updateAll();
            reapplyPlaceholderIdentities();
            clearFinalizePreviews();
            refreshAllPlaceholderPreviews();
            enforcePlaceholderLocks();
            refreshCornerFillPanels();
        } catch (e) { console.warn('[corner_fill] syncProjectAfterUndo', e); }
    }

    function reapplyPlaceholderIdentities() {
        if (typeof Cube === 'undefined' || !Cube.all) return;
        Cube.all.forEach(cube => {
            if (isPlaceholderCube(cube) && !cube._corner_fill_orig_getTypeBehavior) applyPlaceholderIdentity(cube);
        });
    }

    let _origPreviewRaycast = null;
    function patchPreviewRaycast() {
        try {
            if (typeof Preview === 'undefined' || !Preview.prototype || !Preview.prototype.raycast) return;
            if (_origPreviewRaycast) return;
            _origPreviewRaycast = Preview.prototype.raycast;
            Preview.prototype.raycast = function (event, options) {
                if (!options) options = (Toolbox && Toolbox.selected && Toolbox.selected.raycast_options) || 0;
                try {
                    if (typeof convertTouchEvent === 'function') convertTouchEvent(event);
                    const canvas_offset = this.canvas.getBoundingClientRect();
                    this.mouse.x = ((event.clientX - canvas_offset.left) / this.width) * 2 - 1;
                    this.mouse.y = -((event.clientY - canvas_offset.top) / this.height) * 2 + 1;
                    this.raycaster.setFromCamera(this.mouse, this.camera);

                    const proxyMeshes = getVisiblePlaceholderProxyMeshes();
                    if (proxyMeshes.length) {
                        const proxyHits = this.raycaster.intersectObjects(proxyMeshes, false);
                        if (proxyHits.length) {
                            const native = _origPreviewRaycast.call(this, event, options);
                            const proxyHit = proxyHits[0];
                            const proxyDistance = proxyHit.distance;
                            const ownerUuid = proxyHit.object._corner_fill_owner_uuid;
                            const cube = findPlaceholderByUuid(ownerUuid);
                            if (cube) {
                                const proxyResult = {
                                    type: 'element',
                                    event,
                                    intersects: proxyHits,
                                    face: 'south',
                                    element: cube
                                };
                                if (cube[PLACEHOLDER_PROP] && cube[PLACEHOLDER_PROP].display === 'triangle_preview') return proxyResult;
                                if (!native || !native.intersects || !native.intersects.length) return proxyResult;
                                const nativeDistance = native.intersects[0].distance;
                                if (proxyDistance <= nativeDistance + 0.001) return proxyResult;
                                return native;
                            }
                        }
                    }
                } catch (err) { console.warn('[corner_fill] patched raycast', err); }
                return _origPreviewRaycast.call(this, event, options);
            };
        } catch (e) { console.warn('[corner_fill] patchPreviewRaycast', e); }
    }

    function unpatchPreviewRaycast() {
        try {
            if (_origPreviewRaycast && typeof Preview !== 'undefined' && Preview.prototype) {
                Preview.prototype.raycast = _origPreviewRaycast;
                _origPreviewRaycast = null;
            }
        } catch (e) { console.warn('[corner_fill] unpatchPreviewRaycast', e); }
    }

    // SECTION: Raycaster & Input Handling
    function getRaycasterResult(e) {
        try {
            const preview = Preview.selected;
            if (!preview || !preview.camera) return null;
            const canvasEl = e.target.closest('canvas');
            if (!canvasEl) return null;
            const rect = canvasEl.getBoundingClientRect();
            const mouse = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
            const rc = new THREE.Raycaster();
            rc.setFromCamera(mouse, preview.camera);
            const meshes = [];
            meshes.push(...getVisiblePlaceholderProxyMeshes());
            if (typeof Cube !== 'undefined' && Cube.all) {
                Cube.all.forEach(c => {
                    if (isPlaceholderCube(c) && c[PLACEHOLDER_PROP].display === 'triangle_preview') return;
                    if (c.mesh) meshes.push(c.mesh);
                });
            }
            if (typeof Mesh !== 'undefined' && Mesh.all) meshes.push(...Mesh.all.map(m => m.mesh).filter(Boolean));

            if (!meshes.length) return null;
            const intersects = rc.intersectObjects(meshes, false);
            if (intersects.length) {
                const hit = intersects[0];
                const ownerUuid = hit.object._corner_fill_owner_uuid;
                if (ownerUuid) {
                    const element = findPlaceholderByUuid(ownerUuid);
                    if (element) return { element, cube: element, point: hit.point };
                }
                const cubeList = (typeof Cube !== 'undefined' && Cube.all) ? Cube.all : [];
                const meshList = (typeof Mesh !== 'undefined' && Mesh.all) ? Mesh.all : [];
                const allElements = [...cubeList, ...meshList];
                const element = allElements.find(el => el.mesh === hit.object);
                return { element, cube: element, point: hit.point };
            }
        } catch (err) { console.warn('[corner_fill] getRaycasterResult', err); }
        return null;
    }

    function onPointerMove(e) {
        // Vertex-edit drag: resolve new world position via raycast on other elements.
        if (vertexEditState && vertexEditState.dragIndex >= 0) {
            const marker = vertexEditState.markers[vertexEditState.dragIndex];
            const res = getRaycasterResult(e);
            if (res && res.point && res.element !== vertexEditState.cube) {
                const corners = getElementCornersWorld(res.element);
                let target = res.point.clone();
                if (corners.length) {
                    let closest = corners[0], minD = closest.distanceTo(res.point);
                    for (let i = 1; i < corners.length; i++) {
                        const d = corners[i].distanceTo(res.point);
                        if (d < minD) { minD = d; closest = corners[i]; }
                    }
                    target = closest;
                }
                marker.position.copy(target);
            }
            return;
        }

        if (!Toolbox || !Toolbox.selected || Toolbox.selected.id !== TOOL_ID) {
            if (hoverMarker) hoverMarker.visible = false;
            return;
        }
        if (!e.target || !e.target.closest || !e.target.closest('canvas')) {
            if (hoverMarker) hoverMarker.visible = false;
            return;
        }
        const res = getRaycasterResult(e);
        if (res && res.element) {
            const corners = getElementCornersWorld(res.element);
            if (!corners.length) return;
            let closest = corners[0], minD = closest.distanceTo(res.point);
            for (let i = 1; i < corners.length; i++) {
                const d = corners[i].distanceTo(res.point);
                if (d < minD) { minD = d; closest = corners[i]; }
            }
            if (hoverMarker) { hoverMarker.position.copy(closest); hoverMarker.visible = true; }
        } else if (hoverMarker) hoverMarker.visible = false;
    }

    function onContextMenu(e) {
        if (!e.target || !e.target.closest || !e.target.closest('canvas')) return;
        if (Toolbox && Toolbox.selected && Toolbox.selected.id === TOOL_ID) {
            e.preventDefault(); e.stopPropagation();
        }
    }

    function onKeyDown(e) {
        if (e.key !== 'Escape') return;
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
        if (vertexEditState) {
            e.preventDefault(); e.stopPropagation();
            exitVertexEditMode();
            refreshCornerFillPanels();
            Blockbench.showQuickMessage('已退出顶点编辑', 1200);
            return;
        }
        if (isCornerFillToolSelected()) {
            e.preventDefault(); e.stopPropagation();
            clickedPoints = [];
            clearFixedMarkers();
            if (hoverMarker) hoverMarker.visible = false;
            switchBackToPreviousTool('已退出创建模式');
            return;
        }
    }

    function pickVertexHandle(e) {
        if (!vertexEditState) return -1;
        try {
            const preview = Preview.selected;
            if (!preview || !preview.camera) return -1;
            const canvasEl = e.target && e.target.closest && e.target.closest('canvas');
            if (!canvasEl) return -1;
            const rect = canvasEl.getBoundingClientRect();
            const mouse = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
            const rc = new THREE.Raycaster();
            rc.setFromCamera(mouse, preview.camera);
            const hits = rc.intersectObjects(vertexEditState.markers, false);
            if (!hits.length) return -1;
            return vertexEditState.markers.indexOf(hits[0].object);
        } catch (err) { console.warn('[corner_fill] pickVertexHandle', err); return -1; }
    }

    function onPointerUp(e) {
        // Commit a vertex-edit drag.
        if (vertexEditState && vertexEditState.dragIndex >= 0) {
            const idx = vertexEditState.dragIndex;
            const marker = vertexEditState.markers[idx];
            vertexEditState.dragIndex = -1;
            const newPoints = vertexEditState.markers.map(m => m.position.clone());
            const cube = vertexEditState.cube;
            // commit
            const ok = rebuildPlaceholderGeometry(cube, newPoints);
            if (!ok) {
                // revert marker to old data.points
                syncSinglePlaceholderWorldPoints(cube);
                const pts = (cube[PLACEHOLDER_PROP].points || []).map(p => new THREE.Vector3().fromArray(p));
                if (pts[idx] && marker) marker.position.copy(pts[idx]);
            } else {
                // re-anchor markers to the freshly committed world points
                const pts = (cube[PLACEHOLDER_PROP].points || []).map(p => new THREE.Vector3().fromArray(p));
                pts.forEach((p, i) => { if (vertexEditState && vertexEditState.markers[i]) vertexEditState.markers[i].position.copy(p); });
            }
            return;
        }
    }

    function onPointerDown(e) {
        if (!e.target || !e.target.closest || !e.target.closest('canvas')) return;
        if (e.altKey) return;

        if (vertexEditState && e.button === 0) {
            const handleHit = pickVertexHandle(e);
            if (handleHit >= 0) {
                e.preventDefault(); e.stopPropagation();
                vertexEditState.dragIndex = handleHit;
                return;
            }
        }

        if (!Toolbox || !Toolbox.selected || Toolbox.selected.id !== TOOL_ID) return;

        if (e.button === 2) {
            e.preventDefault(); e.stopPropagation();
            if (clickedPoints.length > 0) {
                clickedPoints.pop();
                const m = fixedMarkers.pop();
                if (m) {
                    try { if (m.parent) m.parent.remove(m); m.geometry.dispose(); m.material.dispose(); } catch (err) { console.warn('[corner_fill]', err); }
                }
                refreshCornerFillPanels();
                Blockbench.showQuickMessage(`已撤销上一点（当前 ${clickedPoints.length}/3）`, 1000);
            } else {
                switchBackToPreviousTool('已退出创建模式');
            }
            return;
        }

        if (e.button !== 0) return;
        if (!hoverMarker || !hoverMarker.visible) return;
        e.preventDefault(); e.stopPropagation();

        const pos = hoverMarker.position.clone();
        if (clickedPoints.some(p => p.distanceTo(pos) < DUPLICATE_POINT_THRESHOLD)) return;
        clickedPoints.push(pos);
        addFixedMarker(pos);
        refreshCornerFillPanels();

        if (clickedPoints.length === 3) {
            createPlaceholderFromPoints(clickedPoints);
            clickedPoints = [];
            clearFixedMarkers();
            refreshCornerFillPanels();
        } else {
            Blockbench.showQuickMessage(`已点 ${clickedPoints.length}/3 · 右键撤销上一点`, 1200);
        }
    }

    function switchBackToPreviousTool(message) {
        try {
            let targetTool = null;
            if (lastNonFillerToolId && typeof BarItems !== 'undefined' && BarItems[lastNonFillerToolId]) {
                targetTool = BarItems[lastNonFillerToolId];
            }
            if (!targetTool && typeof BarItems !== 'undefined') {
                const fallbacks = ['move_tool', 'resize_tool', 'rotate_tool', 'vertex_snap_tool', 'pan_tool'];
                for (const id of fallbacks) {
                    if (BarItems[id]) { targetTool = BarItems[id]; break; }
                }
            }
            if (targetTool && typeof targetTool.select === 'function') {
                targetTool.select();
                Blockbench.showQuickMessage(message || '已退出三点补角工具', 1200);
            } else {
                Blockbench.showQuickMessage(message || '已退出（未找到可切回的工具）', 1200);
            }
        } catch (e) { console.warn('[corner_fill] switchBackToPreviousTool', e); }
    }

    function activateFillerTool() {
        try {
            exitVertexEditMode();
            if (fillTool && typeof fillTool.select === 'function') fillTool.select();
            refreshCornerFillPanels();
        } catch (e) { console.warn('[corner_fill] activateFillerTool', e); }
    }

    function syncSinglePlaceholderWorldPoints(cube) {
        if (!isPlaceholderCube(cube) || !cube.mesh) return;
        const data = cube[PLACEHOLDER_PROP];
        if (!data.localPoints || !data.localPoints.length) return;
        const parentObj = cube.mesh.parent;
        if (parentObj) parentObj.updateMatrixWorld(true);
        data.points = data.localPoints.map(lp => {
            let v = new THREE.Vector3(
                lp[0] + cube.origin[0],
                lp[1] + cube.origin[1],
                lp[2] + cube.origin[2]
            );
            if (cube.parent && cube.parent !== 'root') {
                v = parentPropertySpaceToWorld(v, cube.parent);
            } else if (parentObj) {
                v.applyMatrix4(parentObj.matrixWorld);
            }
            return v.toArray();
        });
    }

    function syncPlaceholderWorldPoints() {
        if (typeof Cube === 'undefined' || !Cube.selected) return;
        Cube.selected.forEach(cube => syncSinglePlaceholderWorldPoints(cube));
    }


    let _enforceInFlight = false;
    function enforcePlaceholderLocks() {
        if (_enforceInFlight) return;
        if (typeof Cube === 'undefined' || !Cube.all) return;
        _enforceInFlight = true;
        let anyChanged = false;
        try {
        Cube.all.forEach(cube => {
            if (!isPlaceholderCube(cube)) return;
            const data = cube[PLACEHOLDER_PROP];
            if (!data) return;
            normalizePlaceholderStage(data);
            if (!data.lockedSize) {
                data.lockedSize = [
                    cube.to[0] - cube.from[0],
                    cube.to[1] - cube.from[1],
                    cube.to[2] - cube.from[2]
                ];
            }
            if (!data.lockedRotation) data.lockedRotation = cube.rotation.slice();
            if (!data.lockedOrigin) data.lockedOrigin = cube.origin.slice();

            const curSize = [
                cube.to[0] - cube.from[0],
                cube.to[1] - cube.from[1],
                cube.to[2] - cube.from[2]
            ];
            const curCenter = [
                (cube.from[0] + cube.to[0]) / 2,
                (cube.from[1] + cube.to[1]) / 2,
                (cube.from[2] + cube.to[2]) / 2
            ];
            const sizeChanged = [0, 1, 2].some(i => Math.abs(curSize[i] - data.lockedSize[i]) > 1e-5);
            const rotChanged = [0, 1, 2].some(i => Math.abs(cube.rotation[i] - data.lockedRotation[i]) > 1e-4);
            const centerDrifted = [0, 1, 2].some(i => Math.abs(curCenter[i] - cube.origin[i]) > 1e-5);
            const originDrifted = [0, 1, 2].some(i => Math.abs(cube.origin[i] - data.lockedOrigin[i]) > 1e-5);

            if (!sizeChanged && !rotChanged && !centerDrifted && !originDrifted) return;

            if (rotChanged) cube.rotation = data.lockedRotation.slice();

            if (sizeChanged) {
                cube.from = [
                    curCenter[0] - data.lockedSize[0] / 2,
                    curCenter[1] - data.lockedSize[1] / 2,
                    curCenter[2] - data.lockedSize[2] / 2
                ];
                cube.to = [
                    curCenter[0] + data.lockedSize[0] / 2,
                    curCenter[1] + data.lockedSize[1] / 2,
                    curCenter[2] + data.lockedSize[2] / 2
                ];
            }

            // Move tool translates from/to but leaves origin untouched, which desyncs
            // the child triangle preview from the visible box. Re-anchor origin to the
            // current center so cube.mesh.position tracks the translation.
            const newCenter = [
                (cube.from[0] + cube.to[0]) / 2,
                (cube.from[1] + cube.to[1]) / 2,
                (cube.from[2] + cube.to[2]) / 2
            ];
            if ([0, 1, 2].some(i => Math.abs(newCenter[i] - cube.origin[i]) > 1e-5)) {
                cube.origin = newCenter.slice();
                cube.from = [
                    newCenter[0] - data.lockedSize[0] / 2,
                    newCenter[1] - data.lockedSize[1] / 2,
                    newCenter[2] - data.lockedSize[2] / 2
                ];
                cube.to = [
                    newCenter[0] + data.lockedSize[0] / 2,
                    newCenter[1] + data.lockedSize[1] / 2,
                    newCenter[2] + data.lockedSize[2] / 2
                ];
            }

            data.lockedOrigin = cube.origin.slice();
            syncSinglePlaceholderWorldPoints(cube);

            if (cube.preview_controller) {
                try { if (cube.preview_controller.updateGeometry) cube.preview_controller.updateGeometry(cube); } catch (e) { /* non-critical */ }
                try { if (cube.preview_controller.updateTransform) cube.preview_controller.updateTransform(cube); } catch (e) { /* non-critical */ }
            }
            updatePlaceholderPreview(cube);
            if (data.stage === TRIANGLE_STATES.FINALIZE_PREVIEW) updateFinalizePreview(cube);
            applyPlaceholderDisplayState(cube);
            anyChanged = true;
        });
        if (anyChanged && Canvas && Canvas.updateAll) Canvas.updateAll();
        } finally {
            _enforceInFlight = false;
        }
    }

    function onUpdateView(payload) {
        if (!payload || !payload.element_aspects) return;
        if (!payload.element_aspects.transform && !payload.element_aspects.geometry) return;
        if (!payload.elements || !payload.elements.length) return;
        if (!payload.elements.some(el => isPlaceholderCube(el))) return;
        enforcePlaceholderLocks();
    }

    function cleanupOrphanPlaceholderPreviews() {
        if (typeof Cube === 'undefined' || !Cube.all) return;
        const activeUuids = new Set(Cube.all.filter(c => isPlaceholderCube(c)).map(c => c.uuid));
        placeholderPreviewMeshes.forEach((mesh, uuid) => {
            if (!activeUuids.has(uuid)) {
                disposeMeshGroup(mesh);
                placeholderPreviewMeshes.delete(uuid);
            }
        });
        finalizePreviewMeshes.forEach((mesh, uuid) => {
            if (!activeUuids.has(uuid)) {
                disposeMeshGroup(mesh);
                finalizePreviewMeshes.delete(uuid);
            }
        });
    }

    function startToolWatcher() {
        if (toolWatcherId) return;
        toolWatcherId = setInterval(() => {
            try {
                if (Toolbox && Toolbox.selected && Toolbox.selected.id && Toolbox.selected.id !== TOOL_ID) {
                    lastNonFillerToolId = Toolbox.selected.id;
                }
                cleanupOrphanPlaceholderPreviews();
                reapplyAllPlaceholderDisplayStates();
            } catch (e) { console.warn('[corner_fill] watcher', e); }
        }, WATCHER_INTERVAL_MS);
    }

    function stopToolWatcher() {
        if (toolWatcherId) { clearInterval(toolWatcherId); toolWatcherId = null; }
    }

    function getActiveTexture() {
        if (typeof Texture === 'undefined') return null;
        return Texture.selected || (Texture.all && Texture.all[0]) || null;
    }

    function isCornerFillToolSelected() {
        return !!(typeof Toolbox !== 'undefined' && Toolbox.selected && Toolbox.selected.id === TOOL_ID);
    }

    function getInteractionStatus() {
        if (vertexEditState) return '拖动红色顶点调整占位面；点“完成编辑”退出。';
        if (isCornerFillToolSelected()) {
            return `点击模型顶点创建占位面，当前 ${clickedPoints.length}/3；右键撤销上一点，ESC 退出。`;
        }
        return '';
    }

    function getSelectedNonHolderTriangles() {
        return CornerFillManager.getSelectedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
    }

    function hasFinalizePreview(cubes) {
        return (cubes || []).some(c => normalizePlaceholderStage(c[PLACEHOLDER_PROP]) === TRIANGLE_STATES.FINALIZE_PREVIEW);
    }

    const CornerFillQuickManager = {
        getSelectionMode() {
            try {
                return (typeof BarItems !== 'undefined' && BarItems.selection_mode)
                    ? String(BarItems.selection_mode.value || 'unknown')
                    : 'unknown';
            } catch (e) { return 'unknown'; }
        },

        collectSelection() {
            const selectionMode = this.getSelectionMode();
            const cubes = (typeof Cube !== 'undefined' && Cube.selected) ? Cube.selected.slice() : [];
            const meshes = (typeof Mesh !== 'undefined' && Mesh.selected) ? Mesh.selected.slice() : [];
            const meshFaces = [];
            const meshVertices = [];
            const warnings = [];

            meshes.forEach(mesh => {
                try {
                    const faces = typeof mesh.getSelectedFaces === 'function' ? mesh.getSelectedFaces() : [];
                    (faces || []).forEach(face => meshFaces.push({ mesh, face }));
                } catch (e) {
                    warnings.push(`无法读取 ${mesh.name || 'mesh'} 的面选择`);
                }
                try {
                    const vertices = typeof mesh.getSelectedVertices === 'function' ? mesh.getSelectedVertices() : [];
                    (vertices || []).forEach(vertex => meshVertices.push({ mesh, vertex }));
                } catch (e) {
                    warnings.push(`无法读取 ${mesh.name || 'mesh'} 的点选择`);
                }
            });

            return { selectionMode, cubes, meshes, meshFaces, meshVertices, warnings };
        },

        summarize(payload) {
            payload = payload || this.collectSelection();
            const parts = [];
            if (payload.meshFaces.length) parts.push(`${payload.meshFaces.length} 个 mesh 面`);
            if (payload.meshVertices.length) parts.push(`${payload.meshVertices.length} 个 mesh 点`);
            if (payload.cubes.length) parts.push(`${payload.cubes.length} 个 cube`);
            if (payload.meshes.length && !payload.meshFaces.length && !payload.meshVertices.length) parts.push(`${payload.meshes.length} 个 mesh`);
            return parts.length ? parts.join(' · ') : '未识别选择';
        },

        createFromSelection(options) {
            exitVertexEditMode();
            exitCreateTool();
            const payload = this.collectSelection();
            const total = payload.cubes.length + payload.meshFaces.length + payload.meshVertices.length;
            if (!total) {
                Blockbench.showQuickMessage('快速模式：请先在 Blockbench 选择面、点或元素', 2200);
                return payload;
            }
            const summary = this.summarize(payload);
            const px = Math.max(2, parseInt((options && options.pixelSize) || settings.quick.pixelSize) || 16);
            Blockbench.showQuickMessage(`快速创建算法尚未接入；已识别 ${summary}，像素 ${px}`, 3200);
            return payload;
        }
    };

    const CF_TOKENS = {
        font: '12px',
        fontSm: '11px',
        fontXs: '10px',
        radius: '3px',
        gapXs: '3px',
        gapSm: '5px',
        gapMd: '8px',
        gapLg: '12px',
        rowH: '26px',
        btnH: '24px',
        btnHSm: '22px',
        btnHLg: '28px',
        borderSoft: '1px solid rgba(255,255,255,0.08)',
        borderMed: '1px solid rgba(255,255,255,0.14)',
        borderStrong: '1px solid rgba(255,255,255,0.22)',
        bgPanel: 'transparent',
        bgSoft: 'rgba(255,255,255,0.03)',
        bgElev: 'rgba(255,255,255,0.06)',
        bgHover: 'rgba(255,255,255,0.10)',
        bgSelected: 'rgba(79,124,255,0.22)',
        bgSelectedBorder: '1px solid rgba(79,124,255,0.55)',
        textPrimary: 'var(--color-text, #e6e6e6)',
        textSecondary: '#9aa5b5',
        textMuted: '#7a8393',
        accent: 'var(--color-accent, #4f7cff)',
        variants: {
            primary:  { bg: 'rgba(58,119,166,0.7)',  border: 'rgba(92,154,202,0.6)',  fg: '#fff' },
            danger:   { bg: 'rgba(162,72,72,0.7)',   border: 'rgba(196,102,102,0.6)', fg: '#fff' },
            success:  { bg: 'rgba(55,122,84,0.7)',   border: 'rgba(74,157,110,0.6)',  fg: '#fff' },
            warning:  { bg: 'rgba(147,116,46,0.75)', border: 'rgba(176,140,58,0.6)',  fg: '#fff' }
        },
        status: {
            neutral: { bg: 'rgba(255,255,255,0.05)', fg: '#a7afba', border: 'rgba(255,255,255,0.12)' },
            info:    { bg: 'rgba(58,119,166,0.28)',  fg: '#b9d8ff', border: 'rgba(92,154,202,0.45)' },
            success: { bg: 'rgba(55,122,84,0.30)',   fg: '#b3e8cc', border: 'rgba(74,157,110,0.45)' },
            warning: { bg: 'rgba(147,116,46,0.32)',  fg: '#f2d89b', border: 'rgba(176,140,58,0.5)' }
        }
    };

    function cornerFillButtonStyle(variant, active, disabled) {
        const t = CF_TOKENS;
        const style = {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flex: '0 0 auto',
            minWidth: '0',
            height: t.btnH,
            boxSizing: 'border-box',
            padding: '0 10px',
            fontSize: t.fontSm,
            lineHeight: '1',
            border: t.borderMed,
            borderRadius: t.radius,
            background: t.bgElev,
            color: t.textPrimary,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.4 : 1,
            whiteSpace: 'nowrap',
            margin: '0',
            transition: 'background 0.12s, border-color 0.12s'
        };
        if (active) {
            style.background = t.accent;
            style.borderColor = t.accent;
            style.color = '#fff';
            style.fontWeight = '600';
        } else if (t.variants[variant]) {
            const v = t.variants[variant];
            style.background = v.bg;
            style.borderColor = v.border;
            style.color = v.fg;
        }
        return style;
    }

    function cornerFillSectionStyle() {
        return {
            borderTop: CF_TOKENS.borderSoft,
            paddingTop: CF_TOKENS.gapMd,
            marginTop: CF_TOKENS.gapMd
        };
    }

    function openCornerFillSettingsDialog() {
        const dialog = new Dialog({
            id: 'bedrock_corner_fill_dialog',
            title: '三点补角参数设置',
            form: {
                mode: { label: '生成模式', type: 'select', options: { 'single': '单面', 'edges': '阶梯包边' }, value: settings.mode },
                _sep1: '_',
                singleResolution: { label: '单面模式分辨率', type: 'number', value: settings.singleResolution, min: 2, max: 256 },
                edgesResolution: { label: '阶梯模式分辨率', type: 'number', value: settings.edgesResolution, min: 2, max: 256 },
                sharedRightTriangleSize: { label: '最终化 atlas size (px)', type: 'number', value: settings.sharedRightTriangleSize, min: 4, max: 128 },
                paddingPixels: { label: 'UV 间距 (像素)', type: 'number', value: settings.paddingPixels, min: 0, max: 16 },
                _sep2: '_',
                finalizeStrategy: {
                    label: '最终化策略', type: 'select',
                    options: {
                        shared_rt: '共享右三角 (2-cube · 同色共享 UV)',
                        triple_cube: '3-cube + 角 cap (Nelder-Mead)'
                    },
                    value: settings.finalizeStrategy
                },
                tripleCubePreset: {
                    label: '3-cube 预设', type: 'select',
                    options: {
                        minimal:  '极简 (1 cube · UV 占用最大)',
                        low_cube: '少 cube (2 cube · 覆盖锐角)',
                        balanced: '平衡 (3 cube · 默认)',
                        accurate: '精细 (3-5 cube · 含角 cap)',
                        custom:   '自定义'
                    },
                    value: settings.tripleCubePreset || 'balanced'
                },
                tripleCubeMaxCubes: { label: '自定义 · 最大 cube 数', type: 'number', value: settings.tripleCubeMaxCubes, min: 1, max: 5 },
                preservePattern: { label: '保留已切割图案 (采样源贴图)', type: 'checkbox', value: settings.preservePattern !== false },
                enableCornerCaps: { label: '自定义 · 启用角 cap', type: 'checkbox', value: !!settings.enableCornerCaps },
                cornerCapsAngleDeg: { label: '自定义 · 角 cap 触发阈值 (度)', type: 'number', value: settings.cornerCapsAngleDeg, min: 10, max: 90 },
                cornerCapsRestarts: { label: '自定义 · Nelder-Mead 起点数', type: 'number', value: settings.cornerCapsRestarts, min: 1, max: 5 },
                cornerCapsMaxIter: { label: '自定义 · Nelder-Mead 最大迭代', type: 'number', value: settings.cornerCapsMaxIter, min: 20, max: 200 },
                _sep3: '_',
                selectionHighlight: {
                    label: '选中高亮', type: 'select',
                    options: { off: '关闭', subtle: '轻量', strong: '加粗 + 顶点球' },
                    value: settings.selectionHighlight || 'strong'
                },
                searchReverse: { label: 'UV 查找顺序', type: 'select', options: { false: '从左上到右下', true: '从右下到左上' }, value: settings.searchReverse }
            },
            onConfirm(formData) {
                settings.singleResolution = Math.max(2, parseInt(formData.singleResolution) || 2);
                settings.edgesResolution = Math.max(2, parseInt(formData.edgesResolution) || 2);
                settings.sharedRightTriangleSize = Math.max(4, parseInt(formData.sharedRightTriangleSize) || 16);
                settings.paddingPixels = Math.max(0, parseInt(formData.paddingPixels) || 0);
                settings.searchReverse = formData.searchReverse === 'true';
                settings.mode = formData.mode;
                settings.finalizeStrategy = formData.finalizeStrategy === 'triple_cube' ? 'triple_cube' : 'shared_rt';
                settings.tripleCubePreset = ['minimal','low_cube','balanced','accurate','custom']
                    .includes(formData.tripleCubePreset) ? formData.tripleCubePreset : 'balanced';
                settings.tripleCubeMaxCubes = Math.max(1, Math.min(5, parseInt(formData.tripleCubeMaxCubes) || 3));
                settings.preservePattern = !!formData.preservePattern;
                settings.enableCornerCaps = !!formData.enableCornerCaps;
                settings.cornerCapsAngleDeg = Math.max(10, Math.min(90, parseInt(formData.cornerCapsAngleDeg) || 50));
                settings.cornerCapsRestarts = Math.max(1, Math.min(5, parseInt(formData.cornerCapsRestarts) || 3));
                settings.cornerCapsMaxIter = Math.max(20, Math.min(200, parseInt(formData.cornerCapsMaxIter) || 60));
                settings.selectionHighlight = ['off', 'subtle', 'strong'].includes(formData.selectionHighlight) ? formData.selectionHighlight : 'strong';
                saveSettings();
                dialog.hide();
                refreshAllPlaceholderPreviews();
                refreshCornerFillPanels();
                Blockbench.showQuickMessage('三点补角设置已保存', 1500);
            }
        });
        dialog.show();
    }

    function getManagedPlaceholderFaces() {
        return CornerFillManager.getManagedTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder);
    }

    function getGroupMembersById(groupId) {
        if (!groupId) return [];
        return getManagedPlaceholderFaces().filter(c => c[PLACEHOLDER_PROP].groupId === groupId);
    }

    function padDisplayNumber(index) {
        return String(Math.max(1, index + 1)).padStart(2, '0');
    }

    function getPlaceholderDisplayIndex(cube) {
        const list = getManagedPlaceholderFaces();
        const index = list.indexOf(cube);
        return index >= 0 ? index : 0;
    }

    function getGroupDisplayIndex(groupId) {
        const ids = [];
        getManagedPlaceholderFaces().forEach(c => {
            const gid = c[PLACEHOLDER_PROP].groupId;
            if (gid && !ids.includes(gid)) ids.push(gid);
        });
        const index = ids.indexOf(groupId);
        return index >= 0 ? index : 0;
    }

    function getPlaceholderDisplayName(cube) {
        if (!cube) return '占位';
        const name = cube.name || 'corner_placeholder';
        return name !== 'corner_placeholder' ? name : ('补角 ' + padDisplayNumber(getPlaceholderDisplayIndex(cube)));
    }

    function getPlaceholderShortName(cube) {
        return getPlaceholderDisplayName(cube);
    }

    function getGroupDisplayName(groupId) {
        const holder = CornerFillManager.getGroupHolder(groupId);
        const member = getGroupMembersById(groupId)[0];
        const data = (holder && holder[PLACEHOLDER_PROP]) || (member && member[PLACEHOLDER_PROP]) || {};
        return data.groupName || ('组 ' + padDisplayNumber(getGroupDisplayIndex(groupId)));
    }

    function getGroupName(groupId) {
        return getGroupDisplayName(groupId);
    }

    function setGroupName(groupId, name) {
        const members = getGroupMembersById(groupId);
        const holder = CornerFillManager.getGroupHolder(groupId);
        const affected = [...members, ...(holder ? [holder] : [])];
        if (!affected.length) return;
        Undo.initEdit({ elements: affected });
        affected.forEach(c => { c[PLACEHOLDER_PROP].groupName = name || getGroupName(groupId); });
        Undo.finishEdit('重命名补角组', { elements: affected });
        refreshCornerFillPanels();
    }

    function setGroupColor(groupId, color) {
        const members = getGroupMembersById(groupId);
        if (!members.length) return;
        selectCubes(members, { replace: true });
        CornerFillManager.setSelectedFillColor(color || '#ffffff');
    }

    function formatUvNumber(value) {
        value = parseFloat(value);
        if (!Number.isFinite(value)) return '0';
        return String(Math.round(value * 1000) / 1000);
    }

    function getPlaceholderUvLabel(cube) {
        const rect = CornerFillManager.getUVRect(cube);
        if (!rect) return 'UV 未分配';
        return `UV ${formatUvNumber(rect.u)},${formatUvNumber(rect.v)} ${formatUvNumber(rect.w)}x${formatUvNumber(rect.h)}`;
    }

    function getPlaceholderPaintLabel(cube) {
        const data = cube && cube[PLACEHOLDER_PROP];
        if (!data || normalizePlaceholderStage(data) !== TRIANGLE_STATES.PAINTED) return '未绘制';
        return data.paintMode === PAINT_MODES.TRIANGLE_CUT ? '切割' : '纯色';
    }

    // Global lifecycle stage shared across panel phases.
    // tone: success = done in this step, info = in progress, warning = needs action, neutral = not started
    function getPlaceholderStageBadge(cube) {
        const data = cube && cube[PLACEHOLDER_PROP];
        if (!data) return { label: '占位', tone: 'neutral' };
        if (data.isGroupHolder) return { label: '组占位', tone: 'neutral' };
        const stage = normalizePlaceholderStage(data);
        if (stage === TRIANGLE_STATES.FINALIZED)        return { label: '已最终化', tone: 'success' };
        if (stage === TRIANGLE_STATES.FINALIZE_PREVIEW) return { label: '预览中',   tone: 'info' };
        if (stage === TRIANGLE_STATES.PAINTED) {
            return data.paintMode === PAINT_MODES.TRIANGLE_CUT
                ? { label: '已切图', tone: 'success' }
                : { label: '纯色',   tone: 'success' };
        }
        if (stage === TRIANGLE_STATES.UV_ASSIGNED)      return { label: '待切图', tone: 'warning' };
        return { label: '待分配 UV', tone: 'warning' };
    }

    function selectCubes(cubes, options) {
        options = options || {};
        cubes = (cubes || []).filter(c => c && typeof c.select === 'function');
        if (options.replace !== false && typeof unselectAllElements === 'function') unselectAllElements();
        cubes.forEach(c => c.select({ shiftKey: true }));
        if (typeof updateSelection === 'function') updateSelection();
        refreshCornerFillPanels();
        return cubes;
    }

    function toggleCubes(cubes) {
        (cubes || []).filter(Boolean).forEach(c => {
            if (c.selected && typeof c.unselect === 'function') c.unselect();
            else if (typeof c.select === 'function') c.select({ shiftKey: true });
        });
        if (typeof updateSelection === 'function') updateSelection();
        refreshCornerFillPanels();
    }

    function invertManagedSelection() {
        getManagedPlaceholderFaces().forEach(c => {
            if (c.selected && typeof c.unselect === 'function') c.unselect();
            else if (typeof c.select === 'function') c.select({ shiftKey: true });
        });
        if (typeof updateSelection === 'function') updateSelection();
        refreshCornerFillPanels();
    }

    function buildPlaceholderTree() {
        const managed = getManagedPlaceholderFaces();
        const byGroup = new Map();
        const root = [];
        managed.forEach(cube => {
            const gid = cube[PLACEHOLDER_PROP].groupId;
            if (!gid) root.push(cube);
            else {
                if (!byGroup.has(gid)) byGroup.set(gid, []);
                byGroup.get(gid).push(cube);
            }
        });
        const mapFace = cube => {
            const data = cube[PLACEHOLDER_PROP];
            const hasUV = !!CornerFillManager.getUVRect(cube);
            const badge = getPlaceholderStageBadge(cube);
            return {
                uuid: cube.uuid,
                name: getPlaceholderShortName(cube),
                selected: !!cube.selected,
                status: getPlaceholderStageLabel(cube),
                stageLabel: badge.label,
                stageTone: badge.tone,
                uv: hasUV ? 'UV 已分配' : 'UV 未分配',
                uvDetail: getPlaceholderUvLabel(cube),
                paint: getPlaceholderPaintLabel(cube),
                display: data.display === 'rectangle_edit' ? '矩形' : '三角',
                visible: cube.visibility !== false,
                color: data.fillColor || '#ffffff'
            };
        };
        const groups = Array.from(byGroup.entries()).map(([id, members]) => {
            const holder = CornerFillManager.getGroupHolder(id);
            const allocated = members.filter(c => CornerFillManager.getUVRect(c)).length;
            return {
                id,
                name: getGroupName(id),
                color: CornerFillManager.getGroupColor(id),
                count: members.length,
                allocated,
                uv: holder && holder.faces && holder.faces.south && holder.faces.south.texture ? '共享 UV' : `${allocated}/${members.length} UV`,
                display: members.every(c => c[PLACEHOLDER_PROP].display === 'rectangle_edit') ? '矩形' : '三角',
                selected: members.length > 0 && members.every(c => c.selected),
                members: members.map(mapFace)
            };
        }).sort((a, b) => a.name.localeCompare(b.name));
        return { groups, rootFaces: root.map(mapFace), managedCount: managed.length };
    }

    function buildSelectionContext() {
        const selected = getSelectedNonHolderTriangles();
        const managed = getManagedPlaceholderFaces();
        const groupIds = Array.from(new Set(selected.map(c => c[PLACEHOLDER_PROP].groupId).filter(Boolean)));
        let kind = 'none';
        if (selected.length === 1) kind = 'single';
        else if (selected.length > 1 && groupIds.length === 1 && selected.every(c => c[PLACEHOLDER_PROP].groupId === groupIds[0])) kind = 'group';
        else if (selected.length > 1) kind = 'mixed';
        return {
            selected,
            managed,
            operation: CornerFillManager.getOperationTriangles().filter(c => !c[PLACEHOLDER_PROP].isGroupHolder),
            kind,
            activeGroupId: kind === 'group' ? groupIds[0] : (kind === 'single' ? (selected[0][PLACEHOLDER_PROP].groupId || null) : null)
        };
    }

    function createCornerFillPanelComponentV3() {
        return {
            data() {
                return {
                    panelMode: 'lifecycle',
                    phase: 'model',
                    selectedCount: 0,
                    managedCount: 0,
                    operationCount: 0,
                    treeGroups: [],
                    rootFaces: [],
                    selectionKind: 'none',
                    activeGroupId: null,
                    title: '未选择补角',
                    meta: '',
                    interactionStatus: '',
                    fillColor: '#ffffff',
                    groupName: '',
                    pixelSize: 16,
                    hasTexture: false,
                    textureName: '无贴图',
                    uvAllocated: 0,
                    uvU: 0,
                    uvV: 0,
                    uvW: 0,
                    uvH: 0,
                    finalizeAtlasSize: settings.sharedRightTriangleSize,
                    showAdvancedUV: false,
                    showQuickSettings: false,
                    quickSelectionLabel: '未识别选择',
                    quickSelectionMode: 'unknown',
                    quickPixelSize: settings.quick.pixelSize,
                    quickFillColor: settings.quick.fillColor,
                    quickCreateGroup: settings.quick.createGroup,
                    quickDisplayAfterCreate: settings.quick.displayAfterCreate,
                    selectionKey: '',
                    dragPayload: null
                };
            },
            methods: {
                refresh() {
                    const tree = buildPlaceholderTree();
                    const ctx = buildSelectionContext();
                    const key = `${ctx.kind}:${ctx.selected.map(c => c.uuid).sort().join(',')}:${ctx.activeGroupId || ''}`;
                    if (this.selectionKey !== key) {
                        this.selectionKey = key;
                        this.showAdvancedUV = false;
                        if (vertexEditState && (ctx.selected.length !== 1 || ctx.selected[0] !== vertexEditState.cube)) {
                            exitVertexEditMode();
                        }
                    }
                    this.treeGroups = tree.groups;
                    this.rootFaces = tree.rootFaces;
                    this.managedCount = tree.managedCount;
                    this.selectedCount = ctx.selected.length;
                    this.operationCount = ctx.operation.length;
                    this.selectionKind = ctx.kind;
                    this.activeGroupId = ctx.activeGroupId;
                    this.interactionStatus = getInteractionStatus();
                    const tex = getActiveTexture();
                    this.hasTexture = !!tex;
                    this.textureName = tex ? `${tex.name} (${tex.width || '?'}x${tex.height || '?'})` : '无贴图';
                    this.uvAllocated = ctx.operation.filter(c => CornerFillManager.getUVRect(c)).length;
                    this.quickSelectionMode = CornerFillQuickManager.getSelectionMode();
                    this.quickSelectionLabel = CornerFillQuickManager.summarize(CornerFillQuickManager.collectSelection());

                    if (ctx.kind === 'single') {
                        const cube = ctx.selected[0];
                        const data = cube[PLACEHOLDER_PROP];
                        const rect = CornerFillManager.getUVRect(cube);
                        this.title = getPlaceholderDisplayName(cube);
                        this.meta = this.phaseMeta(ctx.operation);
                        this.fillColor = data.fillColor || '#ffffff';
                        this.pixelSize = data.suggestedPixels ? data.suggestedPixels.w : 16;
                        this.groupName = data.groupId ? getGroupDisplayName(data.groupId) : '';
                        this.uvU = rect ? formatUvNumber(rect.u) : 0;
                        this.uvV = rect ? formatUvNumber(rect.v) : 0;
                        this.uvW = rect ? formatUvNumber(rect.w) : 0;
                        this.uvH = rect ? formatUvNumber(rect.h) : 0;
                    } else if (ctx.kind === 'group') {
                        const members = getGroupMembersById(ctx.activeGroupId);
                        const rect = members.map(c => CornerFillManager.getUVRect(c)).find(Boolean);
                        this.title = getGroupDisplayName(ctx.activeGroupId);
                        this.meta = this.phaseMeta(ctx.operation);
                        this.fillColor = CornerFillManager.getGroupColor(ctx.activeGroupId);
                        this.groupName = getGroupDisplayName(ctx.activeGroupId);
                        this.uvU = rect ? formatUvNumber(rect.u) : 0;
                        this.uvV = rect ? formatUvNumber(rect.v) : 0;
                        this.uvW = rect ? formatUvNumber(rect.w) : 0;
                        this.uvH = rect ? formatUvNumber(rect.h) : 0;
                    } else if (ctx.kind === 'mixed') {
                        this.title = '批量选择';
                        this.meta = this.phaseMeta(ctx.operation);
                    } else {
                        this.title = '未选择补角';
                        this.meta = `${this.managedCount} 面`;
                    }
                },
                phaseMeta(cubes) {
                    cubes = cubes || [];
                    if (!cubes.length) return '';
                    if (this.phase === 'model') {
                        const grouped = cubes.filter(c => c[PLACEHOLDER_PROP].groupId).length;
                        return `${cubes.length} 面 · ${grouped} 已分组`;
                    }
                    if (this.phase === 'texture') return `${this.uvAllocated}/${cubes.length} UV · ${this.textureName}`;
                    const painted = cubes.filter(c => getPlaceholderPaintLabel(c) !== '未绘制').length;
                    return `${painted}/${cubes.length} 已处理`;
                },
                panelStyle() {
                    return {
                        padding: CF_TOKENS.gapMd,
                        fontSize: CF_TOKENS.font,
                        lineHeight: '1.35',
                        color: CF_TOKENS.textPrimary,
                        overflow: 'hidden'
                    };
                },
                modeTabsStyle() {
                    return {
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr',
                        gap: CF_TOKENS.gapXs,
                        marginBottom: CF_TOKENS.gapMd
                    };
                },
                headerStyle() {
                    return {
                        display: 'flex',
                        alignItems: 'center',
                        gap: CF_TOKENS.gapSm,
                        marginBottom: CF_TOKENS.gapMd
                    };
                },
                phaseStripStyle() {
                    return {
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr 1fr',
                        gap: '2px',
                        padding: '2px',
                        background: CF_TOKENS.bgSoft,
                        border: CF_TOKENS.borderSoft,
                        borderRadius: CF_TOKENS.radius,
                        marginBottom: CF_TOKENS.gapMd,
                        minWidth: '0'
                    };
                },
                phaseSegmentStyle(id) {
                    const active = this.phase === id;
                    return {
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px',
                        height: '26px',
                        padding: '0 6px',
                        fontSize: CF_TOKENS.fontSm,
                        fontWeight: active ? '600' : '500',
                        border: 'none',
                        borderRadius: '2px',
                        background: active ? CF_TOKENS.accent : 'transparent',
                        color: active ? '#fff' : CF_TOKENS.textSecondary,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        transition: 'background 0.12s, color 0.12s'
                    };
                },
                phaseDotStyle(stage) {
                    const map = {
                        done:    { bg: '#5fb087', border: '#5fb087' },
                        active:  { bg: 'transparent', border: '#fff' },
                        pending: { bg: 'transparent', border: 'rgba(255,255,255,0.35)' }
                    };
                    const c = map[stage] || map.pending;
                    return {
                        width: '8px',
                        height: '8px',
                        borderRadius: '50%',
                        background: c.bg,
                        border: '1.5px solid ' + c.border,
                        flex: '0 0 auto'
                    };
                },
                actionButtonStyle(disabled, variant) {
                    return cornerFillButtonStyle(variant || 'primary', false, disabled);
                },
                smallButtonStyle(active, disabled, variant) {
                    const style = cornerFillButtonStyle(variant || 'default', active, disabled);
                    style.height = CF_TOKENS.btnHSm;
                    style.padding = '0 8px';
                    return style;
                },
                ghostButtonStyle(active, disabled) {
                    const style = cornerFillButtonStyle('default', active, disabled);
                    style.height = CF_TOKENS.btnHSm;
                    style.padding = '0 8px';
                    style.background = active ? CF_TOKENS.accent : 'transparent';
                    style.borderColor = active ? CF_TOKENS.accent : 'rgba(255,255,255,0.10)';
                    return style;
                },
                iconButtonStyle(disabled, active) {
                    return {
                        width: CF_TOKENS.btnH,
                        height: CF_TOKENS.btnH,
                        minWidth: CF_TOKENS.btnH,
                        flex: '0 0 auto',
                        padding: '0',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        border: active ? `1px solid ${CF_TOKENS.accent}` : CF_TOKENS.borderMed,
                        borderRadius: CF_TOKENS.radius,
                        background: active ? CF_TOKENS.accent : CF_TOKENS.bgSoft,
                        color: active ? '#fff' : CF_TOKENS.textPrimary,
                        opacity: disabled ? 0.4 : 1,
                        cursor: disabled ? 'not-allowed' : 'pointer',
                        transition: 'background 0.12s, border-color 0.12s'
                    };
                },
                listStyle() {
                    return {
                        border: CF_TOKENS.borderSoft,
                        borderRadius: CF_TOKENS.radius,
                        background: CF_TOKENS.bgSoft,
                        padding: '2px',
                        maxHeight: this.phase === 'model' ? '320px' : '260px',
                        overflowY: 'auto',
                        marginBottom: CF_TOKENS.gapMd
                    };
                },
                editorStyle() {
                    return {
                        border: CF_TOKENS.borderSoft,
                        borderRadius: CF_TOKENS.radius,
                        background: CF_TOKENS.bgSoft,
                        padding: CF_TOKENS.gapMd,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: CF_TOKENS.gapMd
                    };
                },
                fieldRowStyle() {
                    return {
                        display: 'flex',
                        alignItems: 'center',
                        gap: CF_TOKENS.gapSm,
                        flexWrap: 'wrap'
                    };
                },
                buttonRowStyle() {
                    return {
                        display: 'flex',
                        alignItems: 'center',
                        gap: CF_TOKENS.gapXs,
                        flexWrap: 'wrap'
                    };
                },
                fieldLabelStyle() {
                    return {
                        color: CF_TOKENS.textSecondary,
                        fontSize: CF_TOKENS.fontSm,
                        flex: '0 0 auto'
                    };
                },
                inputStyle(width) {
                    return {
                        width: width || '100%',
                        minWidth: '0',
                        height: CF_TOKENS.btnHSm,
                        boxSizing: 'border-box',
                        padding: '0 6px',
                        fontSize: CF_TOKENS.fontSm,
                        border: CF_TOKENS.borderMed,
                        borderRadius: CF_TOKENS.radius,
                        background: 'rgba(0,0,0,0.22)',
                        color: CF_TOKENS.textPrimary,
                        outline: 'none'
                    };
                },
                colorInputStyle() {
                    return {
                        width: '32px',
                        height: CF_TOKENS.btnHSm,
                        padding: '1px',
                        border: CF_TOKENS.borderMed,
                        borderRadius: CF_TOKENS.radius,
                        background: 'transparent',
                        cursor: 'pointer'
                    };
                },
                colorChip(color) {
                    return {
                        width: '12px',
                        height: '12px',
                        borderRadius: '50%',
                        background: color || '#ffffff',
                        border: '1px solid rgba(0,0,0,0.4)',
                        boxShadow: '0 0 0 1px rgba(255,255,255,0.18)',
                        boxSizing: 'border-box',
                        flex: '0 0 auto'
                    };
                },
                rowStyle(row, indent) {
                    const t = CF_TOKENS;
                    return {
                        display: 'grid',
                        gridTemplateColumns: `${t.btnH} 1fr auto ${t.btnH}`,
                        alignItems: 'center',
                        gap: t.gapSm,
                        minHeight: t.rowH,
                        padding: indent ? `2px 4px 2px 22px` : '2px 4px',
                        background: row.selected ? t.bgSelected : 'transparent',
                        border: row.selected ? t.bgSelectedBorder : '1px solid transparent',
                        borderRadius: '2px',
                        cursor: 'pointer'
                    };
                },
                rowNameStyle() {
                    return {
                        display: 'flex',
                        alignItems: 'center',
                        gap: CF_TOKENS.gapSm,
                        minWidth: '0',
                        overflow: 'hidden'
                    };
                },
                rowLabelStyle(bold) {
                    return {
                        flex: '1 1 auto',
                        minWidth: '0',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontWeight: bold ? '600' : '500',
                        fontSize: CF_TOKENS.fontSm
                    };
                },
                badgeStyleFromTone(toneName) {
                    const tone = CF_TOKENS.status[toneName] || CF_TOKENS.status.neutral;
                    return {
                        display: 'inline-flex',
                        alignItems: 'center',
                        height: '18px',
                        padding: '0 6px',
                        border: '1px solid ' + tone.border,
                        borderRadius: '9px',
                        background: tone.bg,
                        color: tone.fg,
                        fontSize: CF_TOKENS.fontXs,
                        fontWeight: '500',
                        whiteSpace: 'nowrap',
                        flex: '0 0 auto'
                    };
                },
                groupBadge(group) {
                    if (!group || !group.members.length) return { label: '空组', tone: 'neutral' };
                    const tones = group.members.map(m => m.stageTone);
                    const total = group.members.length;
                    const finalized = group.members.filter(m => m.stageLabel === '已最终化').length;
                    const painted   = group.members.filter(m => m.stageTone === 'success').length;
                    if (finalized === total) return { label: `已最终化 ${total}`, tone: 'success' };
                    if (painted === total)   return { label: `就绪 ${total}`,    tone: 'success' };
                    if (tones.some(t => t === 'warning')) {
                        const pending = group.members.filter(m => m.stageTone !== 'success').length;
                        return { label: `${pending}/${total} 待处理`, tone: 'warning' };
                    }
                    if (tones.some(t => t === 'info')) return { label: `${total} 面`, tone: 'info' };
                    return { label: `${total} 面`, tone: 'neutral' };
                },
                groupHasHidden(group) {
                    return !!(group && group.members && group.members.some(face => !face.visible));
                },
                isEditingSelected() {
                    const selected = getSelectedNonHolderTriangles();
                    return selected.length === 1 && isVertexEditingCube(selected[0]);
                },
                editButtonLabel() {
                    return this.isEditingSelected() ? '完成编辑' : '编辑顶点';
                },
                openSettings() {
                    openCornerFillSettingsDialog();
                },
                phaseStage(id) {
                    const order = ['model', 'texture', 'finish'];
                    const currentIdx = order.indexOf(this.phase);
                    const targetIdx = order.indexOf(id);
                    if (targetIdx === currentIdx) return 'active';
                    if (targetIdx < currentIdx) return 'done';
                    return 'pending';
                },
                phaseHint() {
                    if (this.phase === 'model') return '创建补角，选中后可调整颜色、分组、顶点';
                    if (this.phase === 'texture') return this.hasTexture ? '分配 UV 并预览，可切换矩形/三角显示' : '请先选择/创建一张贴图，再分配 UV';
                    return this.hasTexture ? '对已分配 UV 的补角执行切图或最终化' : '请先选择/创建一张贴图';
                },
                textureStatusStyle() {
                    const tone = this.hasTexture ? CF_TOKENS.status.success : CF_TOKENS.status.warning;
                    return {
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '0 6px',
                        height: '20px',
                        borderRadius: '10px',
                        background: tone.bg,
                        border: '1px solid ' + tone.border,
                        color: tone.fg,
                        fontSize: CF_TOKENS.fontXs,
                        whiteSpace: 'nowrap',
                        maxWidth: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                    };
                },
                selectedCubes() {
                    const ctx = buildSelectionContext();
                    if (ctx.kind === 'group' && ctx.activeGroupId) return getGroupMembersById(ctx.activeGroupId);
                    return ctx.operation && ctx.operation.length ? ctx.operation : ctx.selected;
                },
                ensureSelection() {
                    let cubes = this.selectedCubes();
                    if (cubes.length) return cubes;
                    const all = getManagedPlaceholderFaces();
                    if (all.length === 1) {
                        selectCubes(all, { replace: true });
                        return all;
                    }
                    Blockbench.showQuickMessage('请先选择要处理的补角', 1500);
                    return [];
                },
                setPanelMode(mode) {
                    this.panelMode = mode;
                    this.showAdvancedUV = false;
                    if (mode === 'quick') {
                        exitVertexEditMode();
                        exitCreateTool();
                    }
                    this.refresh();
                },
                setPhase(phase) {
                    this.phase = phase;
                    this.showAdvancedUV = false;
                    this.refresh();
                },
                activateCreate() {
                    this.phase = 'model';
                    activateFillerTool();
                    this.refresh();
                },
                applyDisplay(mode, cubes) {
                    setPlaceholderDisplay(cubes || getManagedPlaceholderFaces(), mode, '切换补角显示', { preserveSelection: true });
                    this.refresh();
                },
                selectFace(uuid, event) {
                    const cube = findPlaceholderByUuid(uuid);
                    if (!cube) return;
                    if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) toggleCubes([cube]);
                    else selectCubes([cube], { replace: true });
                    this.refresh();
                },
                selectGroup(groupId, event) {
                    const members = getGroupMembersById(groupId);
                    if (!members.length) return;
                    if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) toggleCubes(members);
                    else selectCubes(members, { replace: true });
                    this.refresh();
                },
                clearSelection() {
                    if (typeof unselectAllElements === 'function') unselectAllElements();
                    if (typeof updateSelection === 'function') updateSelection();
                    exitVertexEditMode();
                    this.refresh();
                },
                setVisibility(cubes, visible) {
                    cubes = (cubes || []).filter(c => isPlaceholderCube(c) && !c[PLACEHOLDER_PROP].isGroupHolder);
                    if (!cubes.length) return;
                    Undo.initEdit({ elements: cubes });
                    cubes.forEach(c => {
                        c.visibility = visible;
                        applyPlaceholderDisplayState(c);
                    });
                    if (Canvas && Canvas.updateAll) Canvas.updateAll();
                    Undo.finishEdit('切换补角可见性', { elements: cubes });
                    this.refresh();
                },
                toggleFaceVisibility(uuid, event) {
                    if (event) event.stopPropagation();
                    const cube = findPlaceholderByUuid(uuid);
                    if (!cube) return;
                    this.setVisibility([cube], cube.visibility === false);
                },
                toggleGroupVisibility(groupId, event) {
                    if (event) event.stopPropagation();
                    const members = getGroupMembersById(groupId);
                    this.setVisibility(members, members.some(c => c.visibility === false));
                },
                startFaceDrag(uuid, event) {
                    this.dragPayload = { type: 'face', uuid };
                    if (event && event.dataTransfer) event.dataTransfer.setData('text/plain', JSON.stringify(this.dragPayload));
                },
                startGroupDrag(groupId, event) {
                    this.dragPayload = { type: 'group', groupId };
                    if (event && event.dataTransfer) event.dataTransfer.setData('text/plain', JSON.stringify(this.dragPayload));
                },
                readDragPayload(event) {
                    if (this.dragPayload) return this.dragPayload;
                    try {
                        const raw = event && event.dataTransfer && event.dataTransfer.getData('text/plain');
                        return raw ? JSON.parse(raw) : null;
                    } catch (e) { return null; }
                },
                draggedFaces(payload) {
                    if (!payload) return [];
                    if (payload.type === 'group') return getGroupMembersById(payload.groupId);
                    const cube = findPlaceholderByUuid(payload.uuid);
                    if (!cube) return [];
                    const selected = getSelectedNonHolderTriangles();
                    return cube.selected && selected.length ? selected : [cube];
                },
                dropOnGroup(groupId, event) {
                    if (event) event.preventDefault();
                    const payload = this.readDragPayload(event);
                    const target = getGroupMembersById(groupId);
                    if (!payload || !target.length) return;
                    if (payload.type === 'group') CornerFillManager.mergeGroupsInto(groupId, getGroupMembersById(payload.groupId));
                    else {
                        selectCubes([...target.slice(0, 1), ...this.draggedFaces(payload)], { replace: true });
                        CornerFillManager.addSelectionToCurrentGroup();
                    }
                    this.dragPayload = null;
                    this.refresh();
                },
                dropOnRoot(event) {
                    if (event) event.preventDefault();
                    const faces = this.draggedFaces(this.readDragPayload(event));
                    if (!faces.length) return;
                    selectCubes(faces, { replace: true });
                    CornerFillManager.removeFromGroup();
                    this.dragPayload = null;
                    this.refresh();
                },
                applyColor() {
                    const ctx = buildSelectionContext();
                    if (ctx.kind === 'group' && ctx.activeGroupId) setGroupColor(ctx.activeGroupId, this.fillColor);
                    else CornerFillManager.setSelectedFillColor(this.fillColor);
                    this.refresh();
                },
                applyPixelSize() {
                    CornerFillManager.setPixelSizeForCubes(this.ensureSelection(), this.pixelSize);
                    this.refresh();
                },
                applyGroupName() {
                    if (this.activeGroupId) setGroupName(this.activeGroupId, this.groupName);
                    this.refresh();
                },
                createGroup() {
                    CornerFillManager.createGroupFromSelection();
                    this.refresh();
                },
                joinFirstGroup() {
                    const selected = getSelectedNonHolderTriangles();
                    if (!selected.find(c => c[PLACEHOLDER_PROP].groupId)) {
                        Blockbench.showQuickMessage('选区中没有可加入的组', 1600);
                        return;
                    }
                    selectCubes(selected, { replace: true });
                    CornerFillManager.addSelectionToCurrentGroup();
                    this.refresh();
                },
                removeFromGroup() {
                    CornerFillManager.removeFromGroup();
                    this.refresh();
                },
                dissolveActiveGroup() {
                    if (this.activeGroupId) CornerFillManager.deleteGroup(this.activeGroupId);
                    this.refresh();
                },
                editVertices() {
                    const selected = getSelectedNonHolderTriangles();
                    if (selected.length === 1) toggleVertexEdit(selected[0]);
                    else Blockbench.showQuickMessage('顶点编辑一次只能处理一个补角', 1500);
                    this.refresh();
                },
                allocateUV(cubes) {
                    cubes = cubes || this.ensureSelection();
                    if (!cubes.length || !this.hasTexture) return;
                    selectCubes(cubes, { replace: true });
                    CornerFillManager.allocateUVForSelection();
                    this.refresh();
                },
                allocateAllUV() {
                    const all = getManagedPlaceholderFaces();
                    if (!all.length || !this.hasTexture) return;
                    selectCubes(all, { replace: true });
                    CornerFillManager.allocateUVForSelection();
                    this.refresh();
                },
                applyManualUV() {
                    const cubes = this.ensureSelection();
                    if (!cubes.length || !this.hasTexture) return;
                    CornerFillManager.applyUVRectForCubes(cubes, { x: this.uvU, y: this.uvV, w: this.uvW, h: this.uvH });
                    this.refresh();
                },
                releaseUV() {
                    const cubes = this.ensureSelection();
                    if (!cubes.length) return;
                    CornerFillManager.deallocateUVForCubes(cubes);
                    this.refresh();
                },
                paintSolid() {
                    if (!this.hasTexture || !this.ensureSelection().length) return;
                    CornerFillManager.paintSolidFillForSelection();
                    this.refresh();
                },
                cutSelection() {
                    if (!this.hasTexture || !this.ensureSelection().length) return;
                    CornerFillManager.cutPlaceholderSelection();
                    this.refresh();
                },
                confirmFinalize() {
                    const cubes = this.ensureSelection();
                    if (!cubes.length || !this.hasTexture) return;
                    const size = Math.max(2, parseInt(this.finalizeAtlasSize) || 16);
                    if (size !== settings.sharedRightTriangleSize) { settings.sharedRightTriangleSize = size; saveSettings(); }
                    selectCubes(cubes, { replace: true });
                    CornerFillManager.confirmFinalizeSelection(size);
                    this.refresh();
                },
                cutAndFinalize() {
                    const cubes = this.ensureSelection();
                    if (!cubes.length || !this.hasTexture) return;
                    selectCubes(cubes, { replace: true });
                    CornerFillManager.cutPlaceholderSelection();
                    CornerFillManager.confirmFinalizeSelection(this.finalizeAtlasSize);
                    this.refresh();
                },
                solidAndFinalize() {
                    const cubes = this.ensureSelection();
                    if (!cubes.length || !this.hasTexture) return;
                    selectCubes(cubes, { replace: true });
                    CornerFillManager.paintSolidFillForSelection();
                    CornerFillManager.confirmFinalizeSelection(this.finalizeAtlasSize);
                    this.refresh();
                },
                openGlobalMenu(event) {
                    new Menu([
                        { name: '清理孤儿占位', icon: 'cleaning_services', click: () => { cleanupOrphanPlaceholderPreviews(); this.refresh(); } }
                    ]).open(event);
                },
                selectAllManaged() {
                    CornerFillManager.selectAllManaged();
                    this.refresh();
                },
                invertSelection() {
                    invertManagedSelection();
                    this.refresh();
                },
                applyDisplayAll(mode) {
                    if (this.managedCount === 0) return;
                    this.applyDisplay(mode);
                },
                openUVMenu(event) {
                    new Menu([
                        { name: '重新分配 UV', icon: 'texture', click: () => this.allocateUV() },
                        { name: '写入当前 u/v/w/h', icon: 'edit', click: () => this.applyManualUV() },
                        { name: '释放 UV', icon: 'close', click: () => this.releaseUV() }
                    ]).open(event);
                },
                openFaceMenu(uuid, event) {
                    const cube = findPlaceholderByUuid(uuid);
                    if (!cube) return;
                    const groups = this.treeGroups.map(group => ({
                        name: group.name,
                        icon: 'folder',
                        click: () => {
                            selectCubes([getGroupMembersById(group.id)[0], cube].filter(Boolean), { replace: true });
                            CornerFillManager.addSelectionToCurrentGroup();
                            this.refresh();
                        }
                    }));
                    new Menu([
                        { name: '选择', icon: 'select_all', click: () => { selectCubes([cube], { replace: true }); this.refresh(); } },
                        { name: isVertexEditingCube(cube) ? '完成编辑' : '编辑顶点', icon: 'open_with', click: () => { selectCubes([cube], { replace: true }); toggleVertexEdit(cube); this.refresh(); } },
                        { name: '建组', icon: 'create_new_folder', click: () => { selectCubes([cube], { replace: true }); CornerFillManager.createGroupFromCubes([cube]); this.refresh(); } },
                        { name: '加入组', icon: 'folder', children: groups.length ? groups : [{ name: '无可用组', condition: false }] },
                        { name: '移出组', icon: 'folder_open', click: () => { selectCubes([cube], { replace: true }); CornerFillManager.removeFromGroup(); this.refresh(); } },
                        '_',
                        { name: '重命名', icon: 'edit', click: () => this.renameFace(cube) },
                        { name: '删除', icon: 'delete', click: () => { CornerFillManager.deletePlaceholders([cube]); this.refresh(); } }
                    ]).open(event);
                },
                openGroupMenu(groupId, event) {
                    const members = getGroupMembersById(groupId);
                    new Menu([
                        { name: '重命名', icon: 'edit', click: () => this.renameGroup(groupId) },
                        { name: '改组色', icon: 'color_lens', click: () => this.editGroupColor(groupId) },
                        { name: '选择成员', icon: 'select_all', click: () => { selectCubes(members, { replace: true }); this.refresh(); } },
                        { name: '解散组', icon: 'folder_open', click: () => { CornerFillManager.deleteGroup(groupId); this.refresh(); } },
                        { name: '最终化整组', icon: 'done', click: () => { selectCubes(members, { replace: true }); CornerFillManager.confirmFinalizeSelection(this.finalizeAtlasSize); this.refresh(); } }
                    ]).open(event);
                },
                renameFace(cube) {
                    const dialog = new Dialog({
                        id: 'corner_fill_rename_face',
                        title: '重命名补角',
                        form: { name: { label: '名称', type: 'text', value: getPlaceholderDisplayName(cube) } },
                        onConfirm: form => {
                            Undo.initEdit({ elements: [cube] });
                            cube.name = form.name || 'corner_placeholder';
                            Undo.finishEdit('重命名补角', { elements: [cube] });
                            dialog.hide();
                            this.refresh();
                        }
                    });
                    dialog.show();
                },
                renameGroup(groupId) {
                    const dialog = new Dialog({
                        id: 'corner_fill_rename_group',
                        title: '重命名补角组',
                        form: { name: { label: '组名', type: 'text', value: getGroupDisplayName(groupId) } },
                        onConfirm: form => { setGroupName(groupId, form.name || getGroupDisplayName(groupId)); dialog.hide(); }
                    });
                    dialog.show();
                },
                editGroupColor(groupId) {
                    const dialog = new Dialog({
                        id: 'corner_fill_group_color',
                        title: '修改组色',
                        form: { color: { label: '颜色', type: 'text', value: CornerFillManager.getGroupColor(groupId) } },
                        onConfirm: form => { setGroupColor(groupId, form.color || '#ffffff'); dialog.hide(); }
                    });
                    dialog.show();
                },
                saveQuickSettings() {
                    settings.quick.sourceMode = 'auto';
                    settings.quick.pixelSize = Math.max(2, parseInt(this.quickPixelSize) || 16);
                    settings.quick.fillColor = this.quickFillColor || '#ffffff';
                    settings.quick.createGroup = !!this.quickCreateGroup;
                    settings.quick.displayAfterCreate = this.quickDisplayAfterCreate || 'triangle_preview';
                    settings.quick.postAction = 'placeholder_only';
                    saveSettings();
                },
                runQuickCreate() {
                    this.saveQuickSettings();
                    CornerFillQuickManager.createFromSelection(settings.quick);
                    this.refresh();
                }
            },
            mounted() { this.refresh(); },
            template: `
                <div :style="panelStyle()">
                    <div :style="modeTabsStyle()">
                        <button @click="setPanelMode('lifecycle')" :style="ghostButtonStyle(panelMode === 'lifecycle', false)">生命周期</button>
                        <button @click="setPanelMode('quick')" :style="ghostButtonStyle(panelMode === 'quick', false)">快速</button>
                    </div>

                    <template v-if="panelMode === 'quick'">
                        <div style="border-top:1px solid rgba(255,255,255,0.08);padding-top:8px;">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:7px;">
                                <b style="font-size:12px;">按当前选择创建</b>
                                <span style="color:#9aa5b5;font-size:11px;white-space:nowrap;">{{quickSelectionMode}}</span>
                            </div>
                            <div style="color:#aab2bf;font-size:11px;margin-bottom:8px;">{{quickSelectionLabel}}</div>
                            <button @click="runQuickCreate" :style="actionButtonStyle(false)" style="width:100%;height:28px;">按当前选择快速创建</button>
                            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:8px;">
                                <label style="color:#aab2bf;">颜色</label>
                                <input type="color" v-model="quickFillColor" @change="saveQuickSettings" :style="colorInputStyle()"/>
                                <label style="color:#aab2bf;">像素</label>
                                <input type="number" v-model.number="quickPixelSize" @change="saveQuickSettings" min="2" max="256" :style="inputStyle('64px')"/>
                                <label style="display:inline-flex;align-items:center;gap:4px;color:#aab2bf;font-size:11px;height:23px;"><input type="checkbox" v-model="quickCreateGroup" @change="saveQuickSettings"/>建组</label>
                            </div>
                            <button @click="showQuickSettings = !showQuickSettings" :style="smallButtonStyle(showQuickSettings, false)" style="margin-top:6px;">参数</button>
                            <div v-if="showQuickSettings" style="display:grid;grid-template-columns:60px 1fr;gap:5px;align-items:center;margin-top:6px;color:#aab2bf;">
                                <label>创建后</label>
                                <select v-model="quickDisplayAfterCreate" @change="saveQuickSettings" :style="inputStyle()">
                                    <option value="triangle_preview">三角显示</option>
                                    <option value="rectangle_edit">矩形显示</option>
                                </select>
                            </div>
                        </div>
                    </template>

                    <template v-else>
                        <div :style="headerStyle()">
                            <button @click="activateCreate" :style="actionButtonStyle(false)" title="点击 3 个模型顶点创建补角" style="flex:1;">
                                <i class="material-icons" style="font-size:16px;margin-right:4px;">add</i>创建补角
                            </button>
                            <button @click="openSettings" :style="iconButtonStyle(false)" title="设置">
                                <i class="material-icons" style="font-size:16px;">settings</i>
                            </button>
                        </div>

                        <div :style="phaseStripStyle()">
                            <button @click="setPhase('model')" :style="phaseSegmentStyle('model')">
                                <span :style="phaseDotStyle(phaseStage('model'))"></span>建模
                            </button>
                            <button @click="setPhase('texture')" :style="phaseSegmentStyle('texture')">
                                <span :style="phaseDotStyle(phaseStage('texture'))"></span>贴图
                            </button>
                            <button @click="setPhase('finish')" :style="phaseSegmentStyle('finish')">
                                <span :style="phaseDotStyle(phaseStage('finish'))"></span>完成
                            </button>
                        </div>

                        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;flex-wrap:wrap;">
                            <span style="color:#9aa5b5;font-size:11px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">{{phaseHint()}}</span>
                            <span :style="textureStatusStyle()" v-if="phase !== 'model'" :title="textureName">
                                <i class="material-icons" style="font-size:11px;">{{hasTexture ? 'image' : 'image_not_supported'}}</i>{{hasTexture ? textureName : '无贴图'}}
                            </span>
                        </div>

                        <div v-if="interactionStatus" style="display:flex;align-items:center;gap:6px;margin-bottom:6px;padding:6px 8px;border-radius:3px;background:rgba(79,124,255,0.12);border:1px solid rgba(79,124,255,0.3);color:#cbd9ff;font-size:11px;">
                            <i class="material-icons" style="font-size:13px;">info</i><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">{{interactionStatus}}</span>
                        </div>

                        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
                            <span style="color:#9aa5b5;font-size:11px;">补角列表 · {{selectedCount}}/{{managedCount}}</span>
                            <div style="display:flex;align-items:center;gap:2px;">
                                <button @click="selectAllManaged" :disabled="managedCount === 0" :style="iconButtonStyle(managedCount === 0)" title="全选补角">
                                    <i class="material-icons" style="font-size:15px;">select_all</i>
                                </button>
                                <button @click="invertSelection" :disabled="managedCount === 0" :style="iconButtonStyle(managedCount === 0)" title="反选补角">
                                    <i class="material-icons" style="font-size:15px;">flip_to_back</i>
                                </button>
                                <button @click="clearSelection" :disabled="selectedCount === 0" :style="iconButtonStyle(selectedCount === 0)" title="清空选择">
                                    <i class="material-icons" style="font-size:15px;">deselect</i>
                                </button>
                                <span style="width:1px;height:16px;background:rgba(255,255,255,0.12);margin:0 3px;"></span>
                                <button @click="applyDisplayAll('triangle_preview')" :disabled="managedCount === 0" :style="iconButtonStyle(managedCount === 0)" title="全部三角显示">
                                    <i class="material-icons" style="font-size:15px;">change_history</i>
                                </button>
                                <button @click="applyDisplayAll('rectangle_edit')" :disabled="managedCount === 0" :style="iconButtonStyle(managedCount === 0)" title="全部矩形显示">
                                    <i class="material-icons" style="font-size:15px;">crop_square</i>
                                </button>
                                <button @click.stop="openGlobalMenu($event)" :style="iconButtonStyle(false)" title="更多">
                                    <i class="material-icons" style="font-size:15px;">more_horiz</i>
                                </button>
                            </div>
                        </div>

                        <div :style="listStyle()" @dragover.prevent @drop.stop="dropOnRoot($event)">
                            <div v-if="managedCount === 0" style="color:#7a8393;padding:18px 8px;text-align:center;font-size:11px;">
                                <i class="material-icons" style="font-size:28px;display:block;margin-bottom:6px;color:#5a6271;">change_history</i>
                                暂无补角，点击「创建补角」开始
                            </div>
                            <div v-for="group in treeGroups" :key="group.id">
                                <div :style="rowStyle(group, false)" draggable="true" @dragstart="startGroupDrag(group.id, $event)" @dragover.prevent @drop.stop="dropOnGroup(group.id, $event)" @click="selectGroup(group.id, $event)" @contextmenu.prevent.stop="openGroupMenu(group.id, $event)">
                                    <button @click.stop="toggleGroupVisibility(group.id, $event)" :style="iconButtonStyle(false)" :title="groupHasHidden(group) ? '显示组' : '隐藏组'">
                                        <i class="material-icons" style="font-size:15px;">{{groupHasHidden(group) ? 'visibility_off' : 'visibility'}}</i>
                                    </button>
                                    <div :style="rowNameStyle()">
                                        <i class="material-icons" style="font-size:14px;color:#9aa5b5;">folder</i>
                                        <span :style="colorChip(group.color)"></span>
                                        <span :style="rowLabelStyle(true)">{{group.name}}</span>
                                    </div>
                                    <span :style="badgeStyleFromTone(groupBadge(group).tone)">{{groupBadge(group).label}}</span>
                                    <button @click.stop="openGroupMenu(group.id, $event)" :style="iconButtonStyle(false)" title="组菜单">
                                        <i class="material-icons" style="font-size:15px;">more_vert</i>
                                    </button>
                                </div>
                                <div v-for="face in group.members" :key="face.uuid" :style="rowStyle(face, true)" draggable="true" @dragstart="startFaceDrag(face.uuid, $event)" @click="selectFace(face.uuid, $event)" @contextmenu.prevent.stop="openFaceMenu(face.uuid, $event)">
                                    <button @click.stop="toggleFaceVisibility(face.uuid, $event)" :style="iconButtonStyle(false)" :title="face.visible ? '隐藏' : '显示'">
                                        <i class="material-icons" style="font-size:15px;">{{face.visible ? 'visibility' : 'visibility_off'}}</i>
                                    </button>
                                    <div :style="rowNameStyle()">
                                        <span :style="colorChip(face.color)"></span>
                                        <span :style="rowLabelStyle(false)">{{face.name}}</span>
                                    </div>
                                    <span :style="badgeStyleFromTone(face.stageTone)" :title="face.uvDetail">{{face.stageLabel}}</span>
                                    <button @click.stop="openFaceMenu(face.uuid, $event)" :style="iconButtonStyle(false)" title="补角菜单">
                                        <i class="material-icons" style="font-size:15px;">more_vert</i>
                                    </button>
                                </div>
                            </div>
                            <div v-for="face in rootFaces" :key="face.uuid" :style="rowStyle(face, false)" draggable="true" @dragstart="startFaceDrag(face.uuid, $event)" @click="selectFace(face.uuid, $event)" @contextmenu.prevent.stop="openFaceMenu(face.uuid, $event)">
                                <button @click.stop="toggleFaceVisibility(face.uuid, $event)" :style="iconButtonStyle(false)" :title="face.visible ? '隐藏' : '显示'">
                                    <i class="material-icons" style="font-size:15px;">{{face.visible ? 'visibility' : 'visibility_off'}}</i>
                                </button>
                                <div :style="rowNameStyle()">
                                    <span :style="colorChip(face.color)"></span>
                                    <span :style="rowLabelStyle(false)">{{face.name}}</span>
                                </div>
                                <span :style="badgeStyleFromTone(face.stageTone)" :title="face.uvDetail">{{face.stageLabel}}</span>
                                <button @click.stop="openFaceMenu(face.uuid, $event)" :style="iconButtonStyle(false)" title="补角菜单">
                                    <i class="material-icons" style="font-size:15px;">more_vert</i>
                                </button>
                            </div>
                        </div>

                        <div :style="editorStyle()">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                                <b style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;">{{title}}</b>
                                <span style="color:#8f98a8;font-size:10px;white-space:nowrap;">{{meta}}</span>
                            </div>

                            <template v-if="phase === 'model'">
                                <div v-if="selectionKind === 'none'" style="color:#7a8393;font-size:11px;text-align:center;padding:6px 0;">选中补角后可调整颜色、像素、分组及顶点</div>
                                <template v-else>
                                    <div :style="fieldRowStyle()">
                                        <label :style="fieldLabelStyle()">颜色</label>
                                        <input type="color" v-model="fillColor" @change="applyColor" :style="colorInputStyle()"/>
                                        <label :style="fieldLabelStyle()">像素</label>
                                        <input type="number" v-model.number="pixelSize" @change="applyPixelSize" min="2" max="256" :style="inputStyle('66px')"/>
                                        <button @click="editVertices" :disabled="selectedCount !== 1" :style="smallButtonStyle(isEditingSelected(), selectedCount !== 1)">{{editButtonLabel()}}</button>
                                    </div>
                                    <div :style="buttonRowStyle()">
                                        <button @click="createGroup" :disabled="selectedCount < 1" :style="smallButtonStyle(false, selectedCount < 1)">建组</button>
                                        <button @click="joinFirstGroup" :disabled="selectedCount < 2" :style="smallButtonStyle(false, selectedCount < 2)">入组</button>
                                        <button @click="removeFromGroup" :style="smallButtonStyle(false, false)">移出组</button>
                                        <input v-if="selectionKind === 'group'" type="text" v-model="groupName" @change="applyGroupName" :style="inputStyle('110px')" title="组名"/>
                                        <button v-if="selectionKind === 'group'" @click="dissolveActiveGroup" :style="smallButtonStyle(false, false, 'danger')">解散</button>
                                    </div>
                                </template>
                            </template>

                            <template v-else-if="phase === 'texture'">
                                <div v-if="selectionKind === 'none'" :style="buttonRowStyle()">
                                    <button @click="allocateAllUV" :disabled="managedCount===0 || !hasTexture" :style="actionButtonStyle(managedCount===0 || !hasTexture)">分配全部 UV</button>
                                    <button @click="applyDisplay('rectangle_edit')" :disabled="managedCount===0" :style="smallButtonStyle(false, managedCount===0)">全部矩形</button>
                                    <button @click="applyDisplay('triangle_preview')" :disabled="managedCount===0" :style="smallButtonStyle(false, managedCount===0)">全部三角</button>
                                </div>
                                <template v-else>
                                    <div :style="buttonRowStyle()">
                                        <button @click="allocateUV()" :disabled="!hasTexture" :style="actionButtonStyle(!hasTexture)">{{uvAllocated ? '重分配 UV' : '分配 UV'}}</button>
                                        <button @click="applyDisplay('rectangle_edit', selectedCubes())" :style="smallButtonStyle(false, false)">矩形显示</button>
                                        <button @click="applyDisplay('triangle_preview', selectedCubes())" :style="smallButtonStyle(false, false)">三角显示</button>
                                        <button @click="paintSolid" :disabled="!hasTexture" :style="smallButtonStyle(false, !hasTexture)">纯色</button>
                                        <button @click.stop="openUVMenu($event)" :disabled="!hasTexture" :style="iconButtonStyle(!hasTexture)" title="UV 更多">
                                            <i class="material-icons" style="font-size:15px;">more_vert</i>
                                        </button>
                                    </div>
                                    <div :style="buttonRowStyle()">
                                        <button @click="showAdvancedUV = !showAdvancedUV" :style="smallButtonStyle(showAdvancedUV, false)">
                                            <i class="material-icons" style="font-size:13px;margin-right:3px;">{{showAdvancedUV ? 'expand_less' : 'expand_more'}}</i>UV 数值
                                        </button>
                                    </div>
                                    <div v-if="showAdvancedUV" style="display:grid;grid-template-columns:14px 1fr 14px 1fr;gap:6px 5px;align-items:center;color:#9aa5b5;font-size:11px;padding:6px;background:rgba(0,0,0,0.18);border-radius:3px;">
                                        <label>u</label><input type="number" v-model="uvU" step="0.01" :style="inputStyle()"/>
                                        <label>v</label><input type="number" v-model="uvV" step="0.01" :style="inputStyle()"/>
                                        <label>w</label><input type="number" v-model="uvW" step="0.01" :style="inputStyle()"/>
                                        <label>h</label><input type="number" v-model="uvH" step="0.01" :style="inputStyle()"/>
                                        <span style="grid-column:1 / span 3;"></span>
                                        <button @click="applyManualUV" :disabled="!hasTexture" :style="smallButtonStyle(false, !hasTexture, 'primary')">写入</button>
                                    </div>
                                </template>
                            </template>

                            <template v-else>
                                <div v-if="selectionKind === 'none'" style="color:#7a8393;font-size:11px;text-align:center;padding:6px 0;">选择已分配 UV 的补角即可切图或最终化</div>
                                <template v-else>
                                    <div :style="fieldRowStyle()">
                                        <button @click="cutSelection" :disabled="!hasTexture" :style="actionButtonStyle(!hasTexture)">切图</button>
                                        <button @click="confirmFinalize" :disabled="!hasTexture" :style="actionButtonStyle(!hasTexture, 'success')">最终化</button>
                                        <label :style="fieldLabelStyle()">atlas px</label>
                                        <input type="number" v-model.number="finalizeAtlasSize" min="2" max="128" :style="inputStyle('60px')" title="最终化 atlas 像素"/>
                                    </div>
                                    <div :style="buttonRowStyle()">
                                        <button @click="cutAndFinalize" :disabled="!hasTexture" :style="smallButtonStyle(false, !hasTexture)">切图并最终化</button>
                                        <button @click="solidAndFinalize" :disabled="!hasTexture" :style="smallButtonStyle(false, !hasTexture)">纯色并最终化</button>
                                    </div>
                                </template>
                            </template>
                        </div>
                    </template>
                </div>
            `
        };
    }

    // SECTION: Plugin Registration
    BBPlugin.register(PLUGIN_ID, {
        title: '三点补角工具',
        description: '三点创建补角占位面，并提供 UV 分配、贴图切割、同色组和最终化输出。',
        version: '2.0.0',
        variant: 'both',
        tags: ['Bedrock', 'Geometry', 'Tools'],
        onload() {
            try {
                if (typeof Property !== 'undefined' && typeof Cube !== 'undefined' && Cube.properties && !Cube.properties[PLACEHOLDER_PROP]) {
                    cubeProperty = new Property(Cube, 'object', PLACEHOLDER_PROP, { exposed: false });
                }
            } catch (e) { console.warn('[corner_fill] property registration', e); }

            patchPreviewRaycast();
            initMarkers();
            startToolWatcher();

            Blockbench.on('undo', syncProjectAfterUndo);
            Blockbench.on('redo', syncProjectAfterUndo);
            Blockbench.on('update_selection', syncPlaceholderWorldPoints);
            Blockbench.on('finish_edit', enforcePlaceholderLocks);
            Blockbench.on('finish_edit', cleanupOrphanPlaceholderPreviews);
            Blockbench.on('update_view', onUpdateView);

            settingsAction = new Action(SETTINGS_ID, {
                name: '三点补角 · 设置',
                icon: 'settings',
                description: '调整分辨率、UV 间距、生成模式等参数',
                click() { openCornerFillSettingsDialog(); }
            });
            if (MenuBar && MenuBar.addAction) MenuBar.addAction(settingsAction, 'tools');

            fillTool = new Tool(TOOL_ID, {
                name: '三点补角',
                icon: 'change_history',
                description: '点击 3 个 Cube/Mesh 顶点创建可管理的补角占位面',
                cursor: 'crosshair',
                onSelect() {
                    if (!checkFormatCompatibility()) {
                        switchBackToPreviousTool();
                        return;
                    }
                    const res = settings.mode === 'single' ? settings.singleResolution : settings.edgesResolution;
                    exitVertexEditMode();
                    Blockbench.showQuickMessage(`创建模式 · ${settings.mode === 'single' ? '单面' : '阶梯包边'} ${res}px · 点击 3 个顶点`, 2500);
                    refreshCornerFillPanels();
                },
                onUnselect() {
                    clickedPoints = [];
                    clearFixedMarkers();
                    if (hoverMarker) hoverMarker.visible = false;
                    refreshCornerFillPanels();
                }
            });

            menuAction = new Action(MENU_ID, {
                name: '三点补角 · 激活',
                icon: 'change_history',
                description: '激活三点补角创建工具',
                click() { activateFillerTool(); }
            });
            if (MenuBar && MenuBar.addAction) MenuBar.addAction(menuAction, 'tools');

            try {
                cornerFillPanel = new Panel('corner_fill_panel', {
                    icon: 'change_history',
                    name: '三点补角管理',
                    condition: { modes: ['edit'] },
                    default_position: {
                        slot: 'right_bar',
                        float_position: [0, 0],
                        float_size: [300, 400],
                        height: 400,
                        sidebar_index: 2
                    },
                    component: createCornerFillPanelComponentV3()
                });
                panelSelectionHandler = () => {
                    if (cornerFillPanel && cornerFillPanel.inside_vue) {
                        cornerFillPanel.inside_vue.refresh();
                    }
                };
                Blockbench.on('update_selection', panelSelectionHandler);
            } catch (e) { console.warn('[corner_fill] panel registration', e); }

            window.addEventListener('pointermove', onPointerMove, true);
            window.addEventListener('pointerdown', onPointerDown, true);
            window.addEventListener('pointerup', onPointerUp, true);
            window.addEventListener('contextmenu', onContextMenu, true);
            window.addEventListener('keydown', onKeyDown, true);
        },
        onunload() {
            try {
                stopToolWatcher();
                Blockbench.removeListener('undo', syncProjectAfterUndo);
                Blockbench.removeListener('redo', syncProjectAfterUndo);
                Blockbench.removeListener('update_selection', syncPlaceholderWorldPoints);
                Blockbench.removeListener('finish_edit', enforcePlaceholderLocks);
                Blockbench.removeListener('finish_edit', cleanupOrphanPlaceholderPreviews);
                Blockbench.removeListener('update_view', onUpdateView);
                if (panelSelectionHandler) {
                    Blockbench.removeListener('update_selection', panelSelectionHandler);
                    panelSelectionHandler = null;
                }

                if (fillTool) fillTool.delete();
                if (settingsAction) settingsAction.delete();
                if (menuAction) menuAction.delete();
                if (cornerFillPanel) cornerFillPanel.delete();

                window.removeEventListener('pointermove', onPointerMove, true);
                window.removeEventListener('pointerdown', onPointerDown, true);
                window.removeEventListener('pointerup', onPointerUp, true);
                window.removeEventListener('contextmenu', onContextMenu, true);
                window.removeEventListener('keydown', onKeyDown, true);

                unpatchPreviewRaycast();
                CornerFillManager.dispose();

                if (typeof Cube !== 'undefined' && Cube.all) {
                    Cube.all.forEach(cube => {
                        if (isPlaceholderCube(cube)) {
                            showPlaceholderBaseMesh(cube);
                            restoreCubeIdentity(cube);
                        }
                    });
                }
                removeAllMarkers();
                exitVertexEditMode({ refresh: false });
                textureCanvasCache.clear();
                if (cubeProperty) cubeProperty.delete();

                fillTool = null;
                settingsAction = null;
                menuAction = null;
                cornerFillPanel = null;
                cubeProperty = null;
            } catch (e) { console.warn('[corner_fill] onunload', e); }
        }
    });
})();
