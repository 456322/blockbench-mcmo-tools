    function buildAsyncPickIndexAsync(cubes) {
        if (!state.settings.async_pick_enabled) return;
        const THREE = getTHREE();
        if (!THREE) return;
        noteAsyncPickIndexMutating();
        async_pick_index = [];
        let i = 0;
        const list = (cubes || collectCubes()).slice();
        function step() {
            // 旧的异步构建任务可能在执行途中被 chunk 重建/重新选择路径废弃，
            // 这些路径会把 async_pick_index 置为 null 并重新 schedule 新构建。
            // 旧 idle callback 继续执行时如果不退出，会在 async_pick_index.push(...) 处报 null.push。
            if (!async_pick_index) return;
            const end = Math.min(i + 128, list.length);
            for (; i < end; i++) {
                const cube = list[i];
                const mesh = cube && cube.mesh;
                const rs = render_state_map.get(cube);
                const originalGeometry = rs && rs.geometry && !(rs.geometry.userData && rs.geometry.userData.mcmo_empty) ? rs.geometry : null;
                const pickGeometry = originalGeometry || (mesh && mesh.geometry);
                if (!mesh || !pickGeometry) continue;
                safe(() => {
                    updateCubeMeshWorldMatrix(cube);
                    const geo = pickGeometry;
                    if (!geo.boundingBox) geo.computeBoundingBox();
                    if (!geo.boundingBox) return;
                    const center = getCubeGeometricCenter(cube, mesh, geo);
                    const size = new THREE.Vector3();
                    if (geo.boundingBox) geo.boundingBox.getSize(size);
                    const scale = new THREE.Vector3();
                    const matrixWorld = mesh.matrixWorld.clone();
                    const inverseMatrixWorld = matrixWorld.clone().invert();
                    mesh.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), scale);
                    const radius = Math.max(0.001, size.length() * 0.5 * Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z), 1));
                    const bbox = geo.boundingBox.clone();
                    safe(() => bbox.expandByScalar(0.03));
                    const worldBBox = bbox.clone().applyMatrix4(matrixWorld);
                    async_pick_index.push({
                        cube,
                        center,
                        radius,
                        chunkId: getChunkId(cube),
                        x: center.x,
                        y: center.y,
                        z: center.z,
                        bbox,
                        worldBBox,
                        matrixWorld,
                        inverseMatrixWorld
                    });
                });
            }
            if (i < list.length) {
                if (typeof requestIdleCallback !== 'undefined') requestIdleCallback(step, { timeout: 80 });
                else setTimeout(step, 0);
            } else {
                last_async_pick_index = async_pick_index && async_pick_index.length ? async_pick_index.slice() : last_async_pick_index;
                hover_rebuild_pending_until = 0;
                schedulePostBlockHoverRefresh(0);
                log('async pick index built', async_pick_index.length);
            }
        }
        step();
    }

    function getPickRayFromPointerEvent(event) {
        const THREE = getTHREE();
        const camera = getPreviewCamera();
        if (!THREE || !camera || !event) return null;
        const target = event.target && event.target.getBoundingClientRect ? event.target : (getPreviewCanvases()[0] || null);
        const rect = target && target.getBoundingClientRect ? target.getBoundingClientRect() : null;
        if (!rect || !rect.width || !rect.height) return null;
        const ndc = new THREE.Vector2(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1
        );
        camera.updateMatrixWorld && camera.updateMatrixWorld(true);
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, camera);
        return { ray: raycaster.ray, rect, ndc };
    }

    const _raycast_localRay = { origin: null, direction: null, applyMatrix4: null, intersectBox: null };
    const _raycast_hitTarget = null;
    let _raycast_tempVec = null;
    let _raycast_tempRay = null;

    function ensureRaycastTemps() {
        const THREE = getTHREE();
        if (!THREE) return false;
        if (!_raycast_tempVec) _raycast_tempVec = new THREE.Vector3();
        if (!_raycast_tempRay) _raycast_tempRay = new THREE.Ray();
        return true;
    }

    function rayIntersectIndexedCube(ray, item) {
        if (!ray || !item || !item.bbox || !item.inverseMatrixWorld) return null;
        if (!ensureRaycastTemps()) return null;
        const localRay = _raycast_tempRay;
        localRay.copy(ray);
        localRay.applyMatrix4(item.inverseMatrixWorld);
        const hitVec = _raycast_tempVec;
        let hit = localRay.intersectBox(item.bbox, hitVec);
        if (!hit) {
            if (item.bbox.containsPoint && item.bbox.containsPoint(localRay.origin)) {
                hit = hitVec.copy(localRay.origin);
            } else {
                return null;
            }
        }
        hit.applyMatrix4(item.matrixWorld);
        const distance = ray.origin.distanceTo(hit);
        return {
            item,
            point: hit.clone(),
            distance
        };
    }

    function computeItemScreenInfo(item, camera, rect, outCenter, outCorner) {
        const THREE = getTHREE();
        if (!THREE || !item || !item.center || !camera || !rect) return null;
        outCenter.copy(item.center).project(camera);
        if (outCenter.z < -1 || outCenter.z > 1) return null;
        const sx = (outCenter.x * 0.5 + 0.5) * rect.width;
        const sy = (-outCenter.y * 0.5 + 0.5) * rect.height;
        let screenRadius = 10;
        if (item.bbox && item.matrixWorld) {
            let maxD2 = 0;
            const min = item.bbox.min, max = item.bbox.max;
            const corners = [
                [min.x, min.y, min.z], [min.x, min.y, max.z], [min.x, max.y, min.z], [min.x, max.y, max.z],
                [max.x, min.y, min.z], [max.x, min.y, max.z], [max.x, max.y, min.z], [max.x, max.y, max.z]
            ];
            for (const c of corners) {
                outCorner.set(c[0], c[1], c[2]).applyMatrix4(item.matrixWorld).project(camera);
                if (outCorner.z < -1 || outCorner.z > 1) continue;
                const cx = (outCorner.x * 0.5 + 0.5) * rect.width;
                const cy = (-outCorner.y * 0.5 + 0.5) * rect.height;
                const dx = cx - sx, dy = cy - sy;
                maxD2 = Math.max(maxD2, dx * dx + dy * dy);
            }
            screenRadius = Math.sqrt(maxD2) || screenRadius;
        } else {
            outCorner.copy(item.center).add(new THREE.Vector3(item.radius || 1, 0, 0)).project(camera);
            const rsx = (outCorner.x * 0.5 + 0.5) * rect.width;
            screenRadius = Math.abs(rsx - sx) || screenRadius;
        }
        return { sx, sy, z: outCenter.z, screenRadius: Math.max(8, Math.min(96, screenRadius)) };
    }

    function pickCubeFromPointerEvent(event) {
        const now = nowMs();
        const recoveryActive = isHoverRecoveryActive();
        const activeIndex = async_pick_index && async_pick_index.length ? async_pick_index : null;
        const fallbackIndex = !activeIndex && recoveryActive && last_async_pick_index && last_async_pick_index.length ? last_async_pick_index : null;
        if (!state.settings.async_pick_enabled || (!activeIndex && !fallbackIndex) || !event) {
            if (recoveryActive && canReuseLastHover(event)) return last_hover_pick.cube || null;
            return null;
        }
        const THREE = getTHREE();
        const camera = getPreviewCamera();
        if (!THREE || !camera) {
            if (recoveryActive && canReuseLastHover(event)) return last_hover_pick.cube || null;
            return null;
        }
        const pick = getPickRayFromPointerEvent(event);
        if (!pick) {
            if (recoveryActive && canReuseLastHover(event)) return last_hover_pick.cube || null;
            return null;
        }
        const index = activeIndex || fallbackIndex;

        let bestHit = null;
        for (const item of index) {
            if (!item || !item.cube) continue;
            const hit = rayIntersectIndexedCube(pick.ray, item);
            if (!hit) continue;
            if (!bestHit || hit.distance < bestHit.distance) bestHit = hit;
        }
        if (bestHit) {
            rememberHoverPick(bestHit.item.cube, event);
            return bestHit.item.cube;
        }

        const rect = pick.rect;
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        let best = null;
        let bestScore = Infinity;
        const p = new THREE.Vector3();
        const corner = new THREE.Vector3();
        for (const item of index) {
            if (!item || !item.cube) continue;
            const info = computeItemScreenInfo(item, camera, rect, p, corner);
            if (!info) continue;
            const dx = info.sx - x;
            const dy = info.sy - y;
            const d2 = dx * dx + dy * dy;
            const radius = Math.max(12, info.screenRadius * 1.15);
            if (d2 <= radius * radius) {
                const score = d2 / Math.max(1, radius * radius) + Math.max(0, info.z + 1) * 0.15;
                if (score < bestScore) {
                    bestScore = score;
                    best = item.cube;
                }
            }
        }
        if (best) {
            rememberHoverPick(best, event);
            return best;
        }
        if (recoveryActive && canReuseLastHover(event) && now - Number(last_hover_pick.time || 0) <= Math.max(80, Number(state.settings.hover_rebuild_grace_ms) || 260)) {
            return last_hover_pick.cube || null;
        }
        rememberHoverPick(null, event);
        return null;
    }

    function getNearestCubesByIndex(centerCube, count, maxScan) {
        if (!centerCube || !async_pick_index || !async_pick_index.length) return [];
        const base = async_pick_index.find(item => item.cube === centerCube);
        if (!base) return [centerCube];
        const limit = Math.max(count || 0, Math.min(async_pick_index.length, maxScan || 96));
        const heap = [];
        function pushCandidate(item, d2) {
            if (!item || !item.cube) return;
            if (heap.length < limit) {
                heap.push({ cube: item.cube, d2 });
                heap.sort((a, b) => b.d2 - a.d2);
            } else if (d2 < heap[0].d2) {
                heap[0] = { cube: item.cube, d2 };
                heap.sort((a, b) => b.d2 - a.d2);
            }
        }
        for (const item of async_pick_index) {
            const dx = item.x - base.x;
            const dy = item.y - base.y;
            const dz = item.z - base.z;
            pushCandidate(item, dx * dx + dy * dy + dz * dz);
        }
        heap.sort((a, b) => a.d2 - b.d2);
        const out = [];
        const finalCount = Math.max(1, Number(count) || 1);
        for (const h of heap) {
            if (!out.includes(h.cube)) out.push(h.cube);
            if (out.length >= finalCount) break;
        }
        if (!out.includes(centerCube)) out.unshift(centerCube);
        return out.slice(0, finalCount);
    }

    function getCubesForDirectEdit(centerCube) {
        if (state.settings.edit_minimal_restore_on_pick) {
            return centerCube ? [centerCube] : [];
        }
        if (!state.settings.nearest_restore_enabled) {
            const group = getRestoreRootGroup(centerCube);
            return getGroupCubes(group, centerCube);
        }
        const count = Math.max(1, Number(state.settings.nearest_restore_count) || 24);
        const maxScan = Math.max(count, Number(state.settings.nearest_restore_max_scan) || 96);
        const nearest = getNearestCubesByIndex(centerCube, count, maxScan);
        // 最近恢复模式只恢复最近的真实 Cube，不展开到整组。
        // 展开整组会导致对应 Chunk 代理被隐藏，视觉上像模型大面积消失。
        const out = [];
        nearest.forEach(cube => { if (cube && !out.includes(cube)) out.push(cube); });
        if (!out.includes(centerCube)) out.unshift(centerCube);
        return out.slice(0, count);
    }

    function getDirectEditRestoreSet(centerCube, event) {
        if (!centerCube) return [];
        const restoreSet = getCubesForDirectEdit(centerCube).slice();
        const additive = !!(event && event.type === 'click' && (event.ctrlKey || event.metaKey || event.ctrlOrCmd));
        if (additive) {
            getSelectedCubes().forEach(cube => {
                if (cube && !restoreSet.includes(cube)) restoreSet.push(cube);
            });
        }
        return restoreSet;
    }

    function activateNativeShellForCubes(cubes) {
        const keepRestore = (cubes || []).filter(Boolean);
        if (!keepRestore.length) return [];
        restorePreviouslyRestoredCubesExcept(keepRestore);
        keepRestore.forEach(restoreCube);
        return keepRestore;
    }

    function getRestoreSetForSelectedCubes(selectedCubes) {
        const restoreSet = [];
        (selectedCubes || []).forEach(cube => {
            getCubesForDirectEdit(cube).forEach(candidate => {
                if (candidate && !restoreSet.includes(candidate)) restoreSet.push(candidate);
            });
        });
        return restoreSet;
    }

    function getGroupRestoreSetForSelectedCubes(selectedCubes) {
        const restoreSet = [];
        (selectedCubes || []).forEach(cube => {
            const group = getRestoreRootGroup(cube);
            getGroupCubes(group, cube).forEach(candidate => {
                if (candidate && !restoreSet.includes(candidate)) restoreSet.push(candidate);
            });
        });
        return restoreSet;
    }

    function inferCubeFaceFromPointerEvent(cube, event) {
        if (!cube || !event) return null;
        const THREE = getTHREE();
        if (!THREE) return null;
        const pick = getPickRayFromPointerEvent(event);
        if (!pick || !pick.ray) return null;
        const index = (async_pick_index && async_pick_index.length ? async_pick_index : null)
            || (last_async_pick_index && last_async_pick_index.length ? last_async_pick_index : null);
        let item = index && index.find(it => it && it.cube === cube && it.bbox && it.inverseMatrixWorld);
        if (!item) {
            const mesh = cube.mesh;
            const rs = render_state_map.get(cube);
            const geo = (rs && rs.geometry && !(rs.geometry.userData && rs.geometry.userData.mcmo_empty)) ? rs.geometry : (mesh && mesh.geometry);
            if (!mesh || !geo) return null;
            safe(() => updateCubeMeshWorldMatrix(cube));
            if (!geo.boundingBox) safe(() => geo.computeBoundingBox());
            if (!geo.boundingBox) return null;
            const matrixWorld = mesh.matrixWorld.clone();
            item = {
                cube,
                bbox: geo.boundingBox.clone(),
                matrixWorld,
                inverseMatrixWorld: matrixWorld.clone().invert()
            };
        }
        const hit = rayIntersectIndexedCube(pick.ray, item);
        if (!hit || !hit.point || !item.bbox || !item.inverseMatrixWorld) return null;
        const local = hit.point.clone().applyMatrix4(item.inverseMatrixWorld);
        const min = item.bbox.min;
        const max = item.bbox.max;
        const distances = [
            { face: 'west',  d: Math.abs(local.x - min.x) },
            { face: 'east',  d: Math.abs(local.x - max.x) },
            { face: 'down',  d: Math.abs(local.y - min.y) },
            { face: 'up',    d: Math.abs(local.y - max.y) },
            { face: 'north', d: Math.abs(local.z - min.z) },
            { face: 'south', d: Math.abs(local.z - max.z) }
        ];
        distances.sort((a, b) => a.d - b.d);
        const face = distances[0] && distances[0].face;
        return face && cube.faces && cube.faces[face] ? face : null;
    }

    function selectCubeFaceForEditing(cube, event) {
        if (!cube || !cube.faces) return;
        const face = inferCubeFaceFromPointerEvent(cube, event) || 'north';
        if (!cube.faces[face]) return;
        safe(() => {
            if (typeof UVEditor !== 'undefined') {
                if (typeof UVEditor.getSelectedFaces === 'function') {
                    const selectedFaces = UVEditor.getSelectedFaces(cube, true);
                    if (selectedFaces) {
                        if (typeof selectedFaces.replace === 'function') selectedFaces.replace([face]);
                        else {
                            selectedFaces.length = 0;
                            selectedFaces.push(face);
                        }
                    }
                }
                UVEditor.face = face;
                if (typeof UVEditor.loadData === 'function') UVEditor.loadData();
            }
        });
    }

    function selectCubeForEditing(cube, event) {
        if (!cube) return false;
        const additive = !!(event && (event.ctrlKey || event.metaKey));
        const alreadySelected = additive && getSelectedCubes().includes(cube);
        const nativeEvent = event || {};
        safe(() => {
            if (typeof cube.clickSelect === 'function') {
                cube.clickSelect(nativeEvent, false);
            } else if (typeof cube.select === 'function') {
                cube.select(nativeEvent, false);
            }
        });
        let nowSelected = getSelectedCubes().includes(cube) || !!cube.selected;
        if (additive && alreadySelected && nowSelected) {
            // 代理点击路径下，原生 clickSelect 偶尔不会完成“已选 -> 取消”的 toggle。
            // 这里仅在 Ctrl/Cmd 点击已选 cube 仍保持选中时做兜底取消，尽量贴近 Blockbench 原生语义。
            safe(() => {
                if (typeof cube.unselect === 'function') cube.unselect(true);
                if (typeof Cube !== 'undefined' && Array.isArray(Cube.selected)) {
                    let i; while ((i = Cube.selected.indexOf(cube)) >= 0) Cube.selected.splice(i, 1);
                }
                if (typeof selected !== 'undefined' && Array.isArray(selected)) {
                    let i; while ((i = selected.indexOf(cube)) >= 0) selected.splice(i, 1);
                }
                if (typeof Outliner !== 'undefined' && Array.isArray(Outliner.selected)) {
                    let i; while ((i = Outliner.selected.indexOf(cube)) >= 0) Outliner.selected.splice(i, 1);
                }
            });
            nowSelected = false;
        }
        if (additive) {
            flushDeferredSelectionUpdateNow();
        } else {
            safe(() => typeof Canvas !== 'undefined' && Canvas.updateSelection && Canvas.updateSelection());
        }
        scheduleOutlinerUpdate(state.settings.defer_selection_ui_after_pick_ms);
        return nowSelected;
    }

    function syncSelectedCubesNativeShellNow(selected_cubes) {
        selected_cubes = (selected_cubes || getEffectiveSelectedCubesForMCMO()).filter(c => c && c.mesh);
        if (!selected_cubes.length) {
            returnDirectEditToViewAfterUnselect();
            return false;
        }
        const wasRestoringSelection = mcmo_selection_restore_active;
        mcmo_selection_restore_active = true;
        try {
            activateNativeShellForCubes(getRestoreSetForSelectedCubes(selected_cubes));
            safe(() => typeof Canvas !== 'undefined' && Canvas.updateSelection && Canvas.updateSelection());
            scheduleOutlinerUpdate(state.settings.defer_selection_ui_after_pick_ms);
            setHoverRecoveryWindow();
            scheduleViewUpdate();
        } finally {
            if (!wasRestoringSelection) setTimeout(() => { mcmo_selection_restore_active = false; }, 0);
        }
        return true;
    }

    function isChunkProxyRenderingCube(cube) {
        if (!cube || !state.chunks || !state.chunks.size) return false;
        const chunk = state.chunks.get(getChunkId(cube));
        if (!chunk || !Array.isArray(chunk.meshes) || !chunk.meshes.length) return false;
        let sawRenderedSet = false;
        for (let i = 0; i < chunk.meshes.length; i++) {
            const mesh = chunk.meshes[i];
            if (!mesh || mesh.visible === false || !mesh.parent) continue;
            const rendered = mesh.userData && mesh.userData.mcmo_rendered_cubes;
            if (rendered && typeof rendered.has === 'function') {
                sawRenderedSet = true;
                if (rendered.has(cube)) return true;
            }
        }
        return !sawRenderedSet;
    }

    function restorePreviouslyRestoredCubesExcept(keep) {
        if (!state.settings.restore_previous_on_new_pick) return;
        const nextKeepSet = new Set(keep || []);
        const nextCollapsed = [];
        const nextIdsNeedRebuild = new Set();
        Array.from(mcmo_restored_cubes).forEach(cube => {
            if (!cube || nextKeepSet.has(cube)) return;
            if (state.hidden_cubes.has(cube)) {
                mcmo_restored_cubes.delete(cube);
                return;
            }
            const id = getChunkId(cube);
            if (!isChunkProxyRenderingCube(cube)) nextIdsNeedRebuild.add(id);
            hideCube(cube);
            nextCollapsed.push(cube);
        });
        if (nextCollapsed.length) {
            nextCollapsed.forEach(c => selection_preview_cubes.delete(c));
            if (nextIdsNeedRebuild.size) {
                const ids = Array.from(nextIdsNeedRebuild).filter(Boolean);
                ids.forEach(id => state.restored_chunks.delete(id));
                if (isSmoothEditOperationMode()) {
                    ids.forEach(id => state.restored_chunks.add(id));
                    scheduleEditChunkSync(nextCollapsed.filter(c => ids.includes(getChunkId(c))), state.settings.defer_chunk_sync_after_edit_ms, false);
                } else {
                    rebuildChunksByIds(ids, true);
                }
            }
        }
        return;
    }

    function restoreCubeDirectForEdit(cube, silent, event) {
        if (!cube) return;
        const now = nowMs();
        direct_pick_selection_suppress_until = now + 250;
        enterEditMode(true, false);
        extendSmoothUVSuppressWindow(1200);
        const keepRestore = activateNativeShellForCubes(getDirectEditRestoreSet(cube, event));
        // 普通点击选中不再同步重建 chunk。root 合并代理本来仍完整显示，保留它可避免点击后
        // 立刻触发 BufferGeometry 重建/GPU 预绘制；真正编辑完成后再由 finished_edit 同步。
        
        const selectedAfter = selectCubeForEditing(cube, event);
        stopPreviewControlMovement();
        if (!selectedAfter) {
            // Ctrl 点击已选 Cube 是取消选中。前面为了让原生命中/轮廓可用临时恢复了它，
            // 这里立刻按当前剩余选择收回，避免取消后还裸露真实 cube。
            const remaining = getSelectedCubes();
            restorePreviouslyRestoredCubesExcept(remaining);
            syncSelectedCubesNativeShellNow(remaining);
            scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
            setHoverRecoveryWindow();
            scheduleViewUpdate();
            return;
        }
        // 选中 cube 的同时也选中点击到的面，保持和 Blockbench 原生视口选择一致，
        // 这样 UV/面属性面板不会停留在旧 face 或空 face 状态。
        setTimeout(() => {
            if (!state.enabled || navigation_drag_active) return;
            selectCubeFaceForEditing(cube, event);
        }, Math.max(0, Number(state.settings.defer_selection_ui_after_pick_ms) || 0));
        // 选中后保持真实 Cube 可见，方便 Blockbench 原生选中轮廓/高亮显示。
        // 预览合并 Mesh 只在快速代理拖动过程中临时使用。
        scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
        setHoverRecoveryWindow();
        scheduleViewUpdate();
        if (!silent) quick(`已恢复 ${keepRestore.length} 个 Cube，可直接编辑`);
    }

    function disposeLightweightHoverHighlight() {
        if (mcmo_hover_highlight && mcmo_hover_highlight.parent) mcmo_hover_highlight.parent.remove(mcmo_hover_highlight);
        safe(() => {
            if (mcmo_hover_highlight && mcmo_hover_highlight.children) {
                mcmo_hover_highlight.children.forEach(child => {
                    if (child.geometry && child.geometry.dispose) child.geometry.dispose();
                    if (child.material && child.material.dispose) child.material.dispose();
                });
            }
        });
        safe(() => mcmo_hover_highlight && mcmo_hover_highlight.geometry && mcmo_hover_highlight.geometry.dispose());
        safe(() => mcmo_hover_highlight && mcmo_hover_highlight.material && mcmo_hover_highlight.material.dispose());
        mcmo_hover_highlight = null;
        mcmo_hover_highlight_cube = null;
        if (mcmo_hover_highlight_raf) {
            try { cancelAnimationFrame(mcmo_hover_highlight_raf); } catch (e) {}
            try { clearTimeout(mcmo_hover_highlight_raf); } catch (e) {}
        }
        mcmo_hover_highlight_raf = null;
        if (mcmo_hover_highlight_refresh_timer) clearTimeout(mcmo_hover_highlight_refresh_timer);
        mcmo_hover_highlight_refresh_timer = null;
    }

    function ensureLightweightHoverHighlight() {
        if (!state.settings.lightweight_hover_highlight) return null;
        if (mcmo_hover_highlight) return mcmo_hover_highlight;
        const THREE = getTHREE();
        const scene = getPreviewScene();
        if (!THREE || !scene) return null;
        const geo = new THREE.BoxGeometry(1, 1, 1);
        const mat = new THREE.MeshBasicMaterial({
            color: 0x33ff66,
            transparent: true,
            opacity: 0.22,
            depthWrite: false,
            depthTest: false,
            wireframe: false
        });
        const mesh = new THREE.Mesh(geo, mat);
        const edgeGeo = new THREE.EdgesGeometry(geo);
        const edgeMat = new THREE.LineBasicMaterial({ color: 0x00ff66 });
        const edges = new THREE.LineSegments(edgeGeo, edgeMat);
        edges.name = 'MCMO Lightweight Hover Highlight Edges';
        edges.raycast = function() {};
        edges.userData.mcmo_non_interactive = true;
        edges.userData.ignore_raycast = true;
        edges.renderOrder = 10000;
        mesh.add(edges);
        mesh.name = 'MCMO Lightweight Hover Highlight';
        mesh.raycast = function() {};
        mesh.userData.mcmo_non_interactive = true;
        mesh.userData.ignore_raycast = true;
        mesh.visible = false;
        mesh.renderOrder = 9999;
        scene.add(mesh);
        mcmo_hover_highlight = mesh;
        return mesh;
    }

    function updateLightweightHoverHighlight(cube) {
        const mesh = ensureLightweightHoverHighlight();
        if (!mesh) return;
        const THREE = getTHREE();
        if (!cube || !THREE) {
            mesh.visible = false;
            mcmo_hover_highlight_cube = null;
            return;
        }

        mcmo_hover_highlight_cube = cube;

        const rs = render_state_map.get(cube);
        const originalGeometry = rs && rs.geometry && !(rs.geometry.userData && rs.geometry.userData.mcmo_empty) ? rs.geometry : null;
        const displayGeometry = originalGeometry || (cube.mesh && cube.mesh.geometry);

        // 优先使用 RenderState 中保存的原始 geometry。
        // empty_geometry + detach 模式下 cube.mesh.geometry 可能已经被替换成 0 面空几何；
        // 如果继续用它生成 hover box，就会得到一个几乎不可见/位置错误的小点，看起来像“预选中没效果”。
        if (cube.mesh && displayGeometry && displayGeometry.attributes && displayGeometry.attributes.position) {
            safe(() => updateCubeMeshWorldMatrix(cube));
            const geometry = displayGeometry;
            safe(() => {
                if (!geometry.boundingBox && geometry.computeBoundingBox) geometry.computeBoundingBox();
            });
            if (geometry.boundingBox) {
                const localCenter = geometry.boundingBox.getCenter(new THREE.Vector3());
                const localSize = geometry.boundingBox.getSize(new THREE.Vector3());
                const worldCenter = localCenter.clone().applyMatrix4(cube.mesh.matrixWorld);
                const worldPos = new THREE.Vector3();
                const worldQuat = new THREE.Quaternion();
                const worldScale = new THREE.Vector3(1, 1, 1);
                cube.mesh.matrixWorld.decompose(worldPos, worldQuat, worldScale);

                mesh.position.copy(worldCenter);
                mesh.quaternion.copy(worldQuat);
                mesh.scale.set(
                    Math.max(0.001, Math.abs(localSize.x * worldScale.x)),
                    Math.max(0.001, Math.abs(localSize.y * worldScale.y)),
                    Math.max(0.001, Math.abs(localSize.z * worldScale.z))
                );
                mesh.visible = true;
                mesh.updateMatrixWorld && mesh.updateMatrixWorld(true);
                updateView();
                return;
            }
        }

        // 回退：无 mesh/原始 geometry 时只能用 from/to，无法表达旋转。
        if (!Array.isArray(cube.from) || !Array.isArray(cube.to)) {
            mesh.visible = false;
            mcmo_hover_highlight_cube = null;
            return;
        }
        const sx = Math.max(0.001, Math.abs(Number(cube.to[0]) - Number(cube.from[0])));
        const sy = Math.max(0.001, Math.abs(Number(cube.to[1]) - Number(cube.from[1])));
        const sz = Math.max(0.001, Math.abs(Number(cube.to[2]) - Number(cube.from[2])));
        mesh.position.set(
            (Number(cube.from[0]) + Number(cube.to[0])) / 2,
            (Number(cube.from[1]) + Number(cube.to[1])) / 2,
            (Number(cube.from[2]) + Number(cube.to[2])) / 2
        );
        mesh.quaternion.identity();
        mesh.scale.set(sx, sy, sz);
        mesh.visible = true;
        mesh.updateMatrixWorld && mesh.updateMatrixWorld(true);
        updateView();
    }

    function isTransformGizmoInteractionActive(event) {
        // 只在“确实悬停/拖动变换轴”时隐藏插件 hover box。
        // 之前把全局 Transformer 对象也按 name/type 判断，很多 Blockbench 版本里它会一直命中
        // "transform"，导致轻量预选中刚算出来就被立刻隐藏，看起来完全没有效果。
        return isTransformGizmoHoverStateActive(event);
    }

    function updateLightweightHoverHighlightNow(event, force) {
        if (!state.enabled || !state.settings.lightweight_hover_highlight || !state.settings.async_pick_enabled) return;
        if (isPrecisionRaycastToolActive()) return;
        const now = nowMs();
        if (now < undo_redo_suppress_until) return;
        if (!event || Number(event.buttons || 0) !== 0) return;
        if (isTransformGizmoInteractionActive(event)) {
            updateLightweightHoverHighlight(null);
            return;
        }
        const interval = Math.max(0, Number(state.settings.hover_sync_interval) || 12);
        if (!force && interval && now - mcmo_hover_highlight_sync_time < interval) return;
        mcmo_hover_highlight_sync_time = now;
        last_pointer_event = event;

        // 关键：这里必须同步执行。之前走 RAF/setTimeout，若后续同步重建/Blockbench 逻辑堵住主线程，
        // 回调根本没有机会运行，因此用户会看到“堵塞期间没有 hover box”。
        // 当前监听在 capture 阶段且会 stopImmediatePropagation，先同步 pick + render，可以把 box 在堵塞前画出来。
        const cube = pickCubeFromPointerEvent(event);
        if (cube !== mcmo_hover_highlight_cube) updateLightweightHoverHighlight(cube);
    }

    function scheduleLightweightHoverHighlight(event) {
        if (!state.enabled || !state.settings.lightweight_hover_highlight || !state.settings.async_pick_enabled) return;
        if (isPrecisionRaycastToolActive()) return;
        const now = nowMs();
        if (now < undo_redo_suppress_until) return;
        if (!event || Number(event.buttons || 0) !== 0) return;
        // 恢复/重建宽限窗口内不要排队。直接同步画旧索引/旧 hover 结果，否则线程堵塞时定时器不会执行。
        if (isHoverRecoveryActive()) {
            updateLightweightHoverHighlightNow(event, true);
            return;
        }
        if (isTransformGizmoInteractionActive(event)) {
            updateLightweightHoverHighlight(null);
            return;
        }
        last_pointer_event = event;
        if (mcmo_hover_highlight_raf) return;
        const run = () => {
            mcmo_hover_highlight_raf = null;
            const cube = pickCubeFromPointerEvent(last_pointer_event);
            if (cube !== mcmo_hover_highlight_cube) updateLightweightHoverHighlight(cube);
        };
        if (state.settings.hover_highlight_every_two_frames) {
            mcmo_hover_highlight_raf = requestAnimationFrame(() => requestAnimationFrame(run));
        } else {
            mcmo_hover_highlight_raf = requestAnimationFrame(run);
        }
    }

    function isPreviewCanvasEvent(event) {
        if (!event || !event.target) return false;
        if (state.enabled && state.edit_mode && isSmoothEditOperationMode()) {
            let node = event.target;
            for (let i = 0; node && i < 8; i++, node = node.parentNode) {
                if (cached_preview_canvas_set && cached_preview_canvas_set.has(node)) return true;
                if (node.tagName === 'CANVAS') return true;
                if (node.classList && (node.classList.contains('preview') || node.classList.contains('single_canvas_wrapper') || node.classList.contains('split_screen_wrapper'))) return true;
                if (node.id === 'preview') return true;
            }
        }
        // 关键热路径：每次 mousemove/pointermove 都会调用一次。
        // 之前 fall through 到 getPreviewCanvases() 里跑 document.querySelectorAll('canvas')，
        // 在 14000 cube 模型选中后实测占主线程 45% 以上。
        // 这里先用缓存的 Set O(1) 命中判断 event.target / currentTarget；
        // 由于事件 listener 只挂在 preview canvas 上，绝大多数事件能直接命中。
        if (!cached_preview_canvas_set) getPreviewCanvases();
        const set = cached_preview_canvas_set;
        if (set) {
            if (event.target && set.has(event.target)) return true;
            if (event.currentTarget && set.has(event.currentTarget)) return true;
        }
        // 兜底（只在缓存未命中时再走慢路径）：用缓存数组做 contains 判断，不再 querySelectorAll。
        const canvases = cached_preview_canvases || [];
        for (let i = 0; i < canvases.length; i++) {
            const c = canvases[i];
            if (c === event.target) return true;
            if (c && c.contains && c.contains(event.target)) return true;
        }
        return false;
    }

    function invalidatePreviewCanvasCache() {
        cached_preview_canvases = null;
        cached_preview_canvas_set = null;
        cached_preview_canvases_time = 0;
    }

    function shouldSuppressAsyncPickOverEvent(e) {
        if (!state.enabled) return false;
        if (state.edit_mode && !isCubeEditContextActive()) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (isPrecisionRaycastToolActive()) return false;
        if (e.__mcmo_synthetic || e.mcmo_synthetic) return false;
        if (e.type !== 'pointerover' && e.type !== 'mouseover') return false;
        if (!state.settings.suppress_hover_pointerover) return false;
        if (state.edit_mode && isSmoothEditOperationMode() && isCubeEditContextActive()) return true;
        if (!isPreviewCanvasEvent(e)) return false;
        if ((e.ctrlKey || e.metaKey || e.shiftKey) && !navigation_drag_active) return false;
        return true;
    }

    function handleAsyncPickMoveEvent(e) {
        if (!isPreviewCanvasEvent(e)) return;
        if (!shouldUseAsyncPick()) return;
        if (isPrecisionRaycastToolActive()) return;
        if (e.__mcmo_synthetic || e.mcmo_synthetic) return;
        if (e.type !== 'pointermove' && e.type !== 'mousemove') return;
        last_pointer_event = e;
        if (state.edit_mode && isSmoothEditOperationMode() && isCubeEditContextActive() && Number(e.buttons || 0) === 0) {
            extendSmoothUVSuppressWindow(Math.max(250, Number(state.settings.defer_selection_ui_after_pick_ms) || 120));
            if (isTransformGizmoHoverStateActive(e)) {
                disposeLightweightHoverHighlight();
                return;
            }
        }
        if (state.settings.lightweight_hover_highlight) {
            if ((e.ctrlKey || e.metaKey || e.shiftKey) && Number(e.buttons || 0) === 0) {
                updateLightweightHoverHighlightNow(e, false);
                return;
            }
            scheduleLightweightHoverHighlight(e);
        }
    }

    function handleAsyncPickNativeTransformPointerDown(e) {
        if (!isPreviewCanvasEvent(e)) return;
        if (!state.enabled || !state.settings.async_pick_enabled || !isCubeEditContextActive()) return;
        if (e.__mcmo_synthetic || e.mcmo_synthetic) return;
        if (!state.settings.fast_move_proxy_enabled && !state.settings.edit_drag_throttle) return;
        if ((e.type !== 'pointerdown' && e.type !== 'mousedown') || Number(e.button || 0) !== 0) return;
        const now = nowMs();
        const mode = getActiveTransformToolMode();
        const overNativeTransform = isNativeTransformGizmoPointerDown(e, getPreviewFromEvent(e));
        if (overNativeTransform || (mode !== 'move' && e.altKey)) {
            edit_transform_active = true;
            native_edit_transform_active = true;
            native_transform_async_pick_suppress_active = true;
            native_transform_click_suppress_until = Math.max(native_transform_click_suppress_until || 0, now + 2000);
            if (isSmoothEditOperationMode()) scheduleSmoothEditUIFlush(Math.max(200, Number(state.settings.defer_selection_ui_after_pick_ms) || 120));
        }
    }

    function scheduleEditChunkSync(cubes, delay, force) {
        if (!state.enabled) return;
        (cubes || []).forEach(cube => { if (cube) pending_edit_sync_cubes.add(cube); });
        if (force || !isSmoothEditOperationMode()) {
            flushEditChunkSync('force');
            return;
        }
        clearTimeout(pending_edit_sync_timer);
        pending_edit_sync_timer = setTimeout(() => {
            pending_edit_sync_timer = null;
            if (navigation_drag_active || edit_transform_active || native_edit_transform_active) {
                scheduleEditChunkSync([], Math.max(80, Number(state.settings.defer_chunk_sync_after_edit_ms) || 120), false);
                return;
            }
            flushEditChunkSync('deferred');
        }, Math.max(0, Number(delay) || 0));
    }

    function flushEditChunkSync(reason) {
        clearTimeout(pending_edit_sync_timer);
        pending_edit_sync_timer = null;
        if (!state.enabled || navigation_drag_active) return;
        const cubes = Array.from(pending_edit_sync_cubes).filter(c => c && c.mesh);
        pending_edit_sync_cubes.clear();
        if (!cubes.length) return;
        const prevEditMode = state.edit_mode;
        state.edit_mode = true;
        try {
            markChunksForCubes(cubes);
            rebuildDirtyChunkMeshesPreserveRestored(cubes, true);
        } finally {
            state.edit_mode = prevEditMode;
        }
        scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
        setHoverRecoveryWindow();
    }

    function cancelEditChunkSync() {
        clearTimeout(pending_edit_sync_timer);
        pending_edit_sync_timer = null;
        pending_edit_sync_cubes.clear();
    }

    function shouldSuppressAsyncPickForNavigation(e, now) {
        if (isPrecisionRaycastToolActive()) return false;
        const justEndedNavigationDrag = navigation_drag_active || now < navigation_click_suppress_until || (now - Number(navigation_drag_end_time || 0) < 200);
        if (!justEndedNavigationDrag) return false;
        if (e.type === 'pointerup' || e.type === 'mouseup') return false;
        return true;
    }

    function shouldSuppressAsyncPickForNativeTransform(e, now) {
        if (!state.settings.fast_move_proxy_enabled && !state.settings.edit_drag_throttle) return false;
        const suppressNativeTransformPick = native_transform_async_pick_suppress_active
            || now < native_transform_click_suppress_until
            || (!!e.altKey && getActiveTransformToolMode() !== 'move');
        if (!suppressNativeTransformPick) return false;
        native_transform_click_suppress_until = Math.max(native_transform_click_suppress_until || 0, now + 800);
        if (e.type === 'pointerup' || e.type === 'mouseup') return false;
        native_transform_async_pick_suppress_active = false;
        return true;
    }

    function finalizeNativeEditInteraction(now) {
        const suppressMs = Math.min(220, Math.max(120, Number(state.settings.suspend_async_pick_after_edit_drag_ms) || 0));
        async_pick_suppress_until = now + suppressMs;
        direct_pick_selection_suppress_until = Math.max(direct_pick_selection_suppress_until || 0, now + suppressMs);
        native_transform_click_suppress_until = Math.max(native_transform_click_suppress_until || 0, now + suppressMs);
        edit_transform_active = false;
        native_edit_transform_active = false;
        transform_gizmo_rect_cache = null;
        restoreOutlinerAfterEditDrag();
        if (deferred_update_selection_timer || deferred_update_selection_options) {
            flushDeferredSelectionUpdateNow();
        }
        restoreTempHiddenDuringEditDrag();
        flushDeferredEditUpdates();
        const changed = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
        if (changed.length) {
            scheduleEditChunkSync(changed, state.settings.defer_chunk_sync_after_edit_ms, !isSmoothEditOperationMode());
        }
        if (smooth_edit_ui_patch && smooth_edit_ui_patch.dirty) {
            smooth_edit_ui_patch.dirty = false;
            scheduleSmoothEditUIFlush(state.settings.defer_selection_ui_after_pick_ms);
        }
        setHoverRecoveryWindow();
        fast_move_axis = null;
        fast_move_screen_axis = null;
        uninstallFastMoveDocumentListeners();
        scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
    }

    function shouldSuppressAsyncPickForEditInteraction(e, now) {
        if (!state.settings.fast_move_proxy_enabled && !state.settings.edit_drag_throttle) return false;
        if (!(state.edit_mode && edit_transform_active)) return false;
        if (native_edit_transform_active && (e.type === 'pointerup' || e.type === 'mouseup')) {
            return false;
        }
        finalizeNativeEditInteraction(now);
        return true;
    }

    function shouldSuppressAsyncPickForCooldown(e, now) {
        if (now >= async_pick_suppress_until) return false;
        if (e.type === 'pointerup' || e.type === 'mouseup') return false;
        return true;
    }

    function handleAsyncPickSelectionEvent(e) {
        if (!isPreviewCanvasEvent(e)) return false;
        if (!shouldUseAsyncPick()) return false;
        if (e.__mcmo_synthetic || e.mcmo_synthetic) return false;
        if (e.type !== 'click') return false;
        if (e.type === 'click' && e.__mcmo_ignore_click) return false;
        if (safe(() => Modes && Modes.paint && Toolbox && Toolbox.selected && Toolbox.selected.paintTool, false)) return false;
        const nativeToolId = getNativePrecisionToolId();
        if (nativeToolId === 'knife_tool' || nativeToolId === 'vertex_snap_tool') {
            return false;
        }
        if (e.altKey) return false;
        if (!isNativePrecisionToolSelected() && isKnifeToolActive()) return handleKnifeToolProxySelectionClick(e);
        if (!isNativePrecisionToolSelected() && isPrecisionRaycastToolActive()) return false;
        // 修饰键点击仍需要支持代理 -> 原生 shell 的选择桥接；
        // 否则隐藏在 merged proxy 里的 cube 无法参与 Ctrl/Cmd/Shift 多选。
        // 真正容易破坏 Blockbench 原生框选/拖选的是 pointerup/mouseup 路径，
        // 这一轮已经不再在 up 事件上做 async-pick，因此 click 上可以安全放行修饰键。

        const now = nowMs();
        if (now < native_transform_click_suppress_until) return true;
        if (shouldSuppressAsyncPickForNavigation(e, now)) return true;
        if (shouldSuppressAsyncPickForNativeTransform(e, now)) return true;
        if (shouldSuppressAsyncPickForEditInteraction(e, now)) return true;
        if (shouldSuppressAsyncPickForCooldown(e, now)) return true;
        if (now < undo_redo_suppress_until) return false;

        const throttle = Math.max(0, Number(state.settings.pick_throttle_ms) || 0);
        if (async_pick_busy || (throttle && now - async_pick_last_time < throttle)) {
            return true;
        }
        const cube = pickCubeFromPointerEvent(e || last_pointer_event);
        if (!cube) return false;

        async_pick_busy = true;
        async_pick_last_time = now;
        navigation_pointer_down = false;
        navigation_pointer_down_button = -1;
        setNavigationDragActive(false);
        stopPreviewControlMovement();
        try { restoreCubeDirectForEdit(cube, false, e); }
        finally { async_pick_busy = false; }
        return true;
    }

    function handleKnifeToolProxySelectionClick(event) {
        if (!isCubeEditContextActive()) return false;
        if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.ctrlOrCmd)) return false;
        const hasContext = safe(() => typeof KnifeToolContext !== 'undefined' && KnifeToolContext && KnifeToolContext.current, false);
        if (hasContext) return false;
        const cube = pickCubeFromPointerEvent(event || last_pointer_event) || pickCubeForToolFallback(event || last_pointer_event);
        if (!cube) return false;
        enterEditMode(true, false);
        activateNativeShellForCubes(getDirectEditRestoreSet(cube, event));
        const selectedAfter = selectCubeForEditing(cube, event);
        if (!selectedAfter) return false;
        scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
        extendSmoothUVSuppressWindow(500);
        scheduleViewUpdate();
        return true;
    }

    function pickCubeForToolFallback(event) {
        if (!event || typeof Cube === 'undefined' || !Array.isArray(Cube.all)) return null;
        const THREE = getTHREE();
        const pick = getPickRayFromPointerEvent(event);
        if (!THREE || !pick) return null;
        let best = null;
        Cube.all.forEach(cube => safe(() => {
            if (!cube || cube.visibility === false || cube.locked) return;
            const mesh = cube.mesh;
            const rs = render_state_map.get(cube);
            const geometry = rs && rs.geometry && !(rs.geometry.userData && rs.geometry.userData.mcmo_empty) ? rs.geometry : mesh && mesh.geometry;
            if (!mesh || !geometry) return;
            updateCubeMeshWorldMatrix(cube);
            if (!geometry.boundingBox && geometry.computeBoundingBox) geometry.computeBoundingBox();
            if (!geometry.boundingBox) return;
            const item = {
                cube,
                bbox: geometry.boundingBox.clone(),
                matrixWorld: mesh.matrixWorld.clone(),
                inverseMatrixWorld: mesh.matrixWorld.clone().invert()
            };
            const hit = rayIntersectIndexedCube(pick.ray, item);
            if (hit && (!best || hit.distance < best.distance)) best = hit;
        }));
        return best && best.item && best.item.cube || null;
    }

    function pickCubeForAnimationProxy(event) {
        if (!event || typeof Cube === 'undefined' || !Array.isArray(Cube.all)) return null;
        const THREE = getTHREE();
        const pick = getPickRayFromPointerEvent(event);
        if (!THREE || !pick) return null;
        let best = null;
        Cube.all.forEach(cube => safe(() => {
            if (!cube || cube.visibility === false || cube.locked) return;
            const mesh = cube.mesh;
            const rs = render_state_map.get(cube);
            const geometry = rs && rs.geometry && !(rs.geometry.userData && rs.geometry.userData.mcmo_empty) ? rs.geometry : mesh && mesh.geometry;
            if (!mesh || !geometry) return;
            updateCubeMeshWorldMatrix(cube);
            if (!geometry.boundingBox && geometry.computeBoundingBox) geometry.computeBoundingBox();
            if (!geometry.boundingBox) return;
            const item = {
                cube,
                bbox: geometry.boundingBox.clone(),
                matrixWorld: mesh.matrixWorld.clone(),
                inverseMatrixWorld: mesh.matrixWorld.clone().invert()
            };
            const hit = rayIntersectIndexedCube(pick.ray, item);
            if (hit && (!best || hit.distance < best.distance)) best = hit;
        }));
        return best && best.item && best.item.cube || null;
    }

    function getAnimationSelectTargetForCube(cube) {
        let node = cube && cube.parent;
        while (node) {
            if (node.constructor && node.constructor.animator && typeof node.select === 'function') return node;
            node = node.parent;
        }
        return null;
    }

    function makeAnimationRaycastData(event, cube, target) {
        return {
            type: 'element',
            event,
            intersects: [],
            face: null,
            element: cube,
            animation_target: target,
            mcmo_animation_proxy: true
        };
    }

    function raycastAnimationProxy(event) {
        if (!shouldUseAnimationProxyMode() || !isPreviewCanvasEvent(event)) return false;
        if (event && (event.__mcmo_synthetic || event.mcmo_synthetic)) return false;
        const type = event && event.type;
        const isClickEvent = ['pointerdown', 'mousedown', 'click', 'touchstart', 'touchend', 'contextmenu'].includes(type);
        const isToolFallbackEvent = type === 'mousemove' && safe(() => typeof Toolbox !== 'undefined' && Toolbox.selected && typeof Toolbox.selected.onCanvasMouseMove === 'function', false);
        if (!event || (!isClickEvent && !isToolFallbackEvent)) return false;
        const cube = pickCubeForAnimationProxy(event);
        const target = getAnimationSelectTargetForCube(cube);
        if (!cube || !target) return false;
        rememberHoverPick(cube, event);
        return makeAnimationRaycastData(event, cube, target);
    }

    function shouldBypassNativeAnimationRaycast(event) {
        if (!shouldUseAnimationProxyMode() || !event) return false;
        if (event.__mcmo_synthetic || event.mcmo_synthetic) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (isPointerOnTransformGizmo(event, false)) return false;
        const type = String(event.type || '');
        if (type === 'pointerdown' || type === 'mousedown' || type === 'click' || type === 'touchstart' || type === 'touchend' || type === 'contextmenu') {
            return true;
        }
        if (type === 'mousemove' || type === 'pointermove' || type === 'mouseover' || type === 'pointerover') {
            return Number(event.buttons || 0) !== 0;
        }
        return false;
    }

    function shouldSkipAnimationHighlightUpdate() {
        if (!shouldUseAnimationProxyMode() || isNativePrecisionToolSelected()) return false;
        const event = last_pointer_event;
        if (!event) return false;
        if (isPointerOnTransformGizmo(event, false)) return false;
        const type = String(event.type || '');
        if (type !== 'mousemove' && type !== 'pointermove' && type !== 'mouseover' && type !== 'pointerover') return false;
        return Number(event.buttons || 0) !== 0;
    }

    function shouldBypassNativeAnimationMousemove(event) {
        if (!shouldUseAnimationProxyMode() || !event) return false;
        if (event.__mcmo_synthetic || event.mcmo_synthetic) return false;
        if (isNativePrecisionToolSelected()) return false;
        const type = String(event.type || '');
        if (type !== 'mousemove' && type !== 'pointermove' && type !== 'mouseover' && type !== 'pointerover') return false;
        if (Number(event.buttons || 0) === 0) return false;
        if (isPointerOnTransformGizmo(event, false)) return false;
        return true;
    }

    function shouldSuspendAnimationNavigationWork() {
        return !!(shouldUseAnimationProxyMode() && animation_navigation_active && !isNativePrecisionToolSelected());
    }

    function flushAnimationNavigationDeferredWork() {
        if (!animation_raycast_patch) return;
        if (animation_raycast_patch.deferredControls) {
            animation_raycast_patch.deferredControls.forEach(item => safe(() => item.original.apply(item.controls, [])));
            animation_raycast_patch.deferredControls.clear();
        }
        if (animation_raycast_patch.deferredAnnotations) {
            animation_raycast_patch.deferredAnnotations.forEach(item => safe(() => item.original.apply(item.preview, [])));
            animation_raycast_patch.deferredAnnotations.clear();
        }
        if (animation_raycast_patch.deferredOrbitUpdates) {
            animation_raycast_patch.deferredOrbitUpdates.forEach(item => safe(() => item.original.apply(item.gizmo, [])));
            animation_raycast_patch.deferredOrbitUpdates.clear();
        }
    }

    function setAnimationNavigationActive(active) {
        if (animation_navigation_active === active) return;
        animation_navigation_active = active;
        if (!active) flushAnimationNavigationDeferredWork();
    }

    function resetAnimationNavigationState() {
        animation_navigation_pointer_down = false;
        animation_navigation_pointer_down_button = -1;
        setAnimationNavigationActive(false);
    }

    function handleAnimationNavigationEvent(event) {
        if (!event || event.__mcmo_synthetic || event.mcmo_synthetic) return;
        const type = String(event.type || '');
        if (type !== 'blur') last_pointer_event = event;
        if (!shouldUseAnimationProxyMode()) {
            resetAnimationNavigationState();
            return;
        }
        if (isNativePrecisionToolSelected()) {
            resetAnimationNavigationState();
            return;
        }
        if (type === 'blur' || type === 'pointerup' || type === 'mouseup' || type === 'click' || type === 'touchend' || type === 'touchcancel') {
            resetAnimationNavigationState();
            return;
        }
        if (type === 'pointerdown' || type === 'mousedown' || type === 'touchstart') {
            if (!isPreviewCanvasEvent(event)) return;
            animation_navigation_pointer_down = true;
            animation_navigation_pointer_down_x = Number(event.clientX || 0);
            animation_navigation_pointer_down_y = Number(event.clientY || 0);
            animation_navigation_pointer_down_button = Number(event.button || 0);
            if ((animation_navigation_pointer_down_button !== 0 || event.altKey) && !isPointerOnTransformGizmo(event, false)) {
                setAnimationNavigationActive(true);
            }
            return;
        }
        if ((type === 'pointermove' || type === 'mousemove') && (animation_navigation_pointer_down || animation_navigation_active)) {
            const buttons = Number(event.buttons || 0);
            if (buttons === 0) {
                resetAnimationNavigationState();
                return;
            }
            if (isPointerOnTransformGizmo(event, false)) {
                setAnimationNavigationActive(false);
                return;
            }
            if (!animation_navigation_active) {
                const dx = Number(event.clientX || 0) - animation_navigation_pointer_down_x;
                const dy = Number(event.clientY || 0) - animation_navigation_pointer_down_y;
                const movedEnough = (dx * dx + dy * dy) >= 64;
                const leftDown = animation_navigation_pointer_down_button === 0;
                if (!leftDown || event.altKey || movedEnough) {
                    setAnimationNavigationActive(true);
                }
            }
        }
    }

    function installAnimationRaycastPatch() {
        if (animation_raycast_patch) return;
        if (typeof Preview === 'undefined' || !Preview.prototype || typeof Preview.prototype.raycast !== 'function') return;
        const proto = Preview.prototype;
        const original = proto.raycast;
        const mousemoveOriginal = typeof proto.mousemove === 'function' ? proto.mousemove : null;
        const highlightOriginal = (typeof window !== 'undefined' && typeof window.updateCubeHighlights === 'function')
            ? window.updateCubeHighlights
            : null;
        const annotationItems = [];
        const orbitItems = [];
        const controlsItems = [];
        const cleanups = [];
        proto.raycast = function(event, options) {
            const currentEvent = event || last_pointer_event;
            if (currentEvent) last_pointer_event = currentEvent;
            if (!shouldUseAnimationProxyMode()) return original.apply(this, arguments);
            if (shouldBypassNativeAnimationRaycast(currentEvent)) {
                return raycastAnimationProxy(currentEvent) || false;
            }
            const nativeResult = original.apply(this, arguments);
            if (nativeResult) return nativeResult;
            return raycastAnimationProxy(currentEvent) || false;
        };
        if (mousemoveOriginal) {
            proto.mousemove = function(event) {
                if (event) last_pointer_event = event;
                if (shouldBypassNativeAnimationMousemove(event || last_pointer_event)) {
                    clearBlockbenchHoverState();
                    return;
                }
                return mousemoveOriginal.apply(this, arguments);
            };
        }
        if (highlightOriginal) {
            window.updateCubeHighlights = function() {
                if (shouldSkipAnimationHighlightUpdate()) return;
                return highlightOriginal.apply(this, arguments);
            };
        }
        safe(() => {
            if (typeof Preview !== 'undefined' && Preview.all) {
                Preview.all.forEach(preview => {
                    if (!preview) return;
                    if (typeof preview.updateAnnotations === 'function') {
                        const item = { preview, original: preview.updateAnnotations };
                        preview.updateAnnotations = function() {
                            if (shouldSuspendAnimationNavigationWork() && state.settings.suspend_annotation_updates_during_navigation) {
                                if (animation_raycast_patch && animation_raycast_patch.deferredAnnotations) {
                                    animation_raycast_patch.deferredAnnotations.add(item);
                                }
                                return;
                            }
                            return item.original.apply(this, arguments);
                        };
                        annotationItems.push(item);
                    }
                    if (preview.orbit_gizmo && typeof preview.orbit_gizmo.update === 'function') {
                        const item = { gizmo: preview.orbit_gizmo, original: preview.orbit_gizmo.update };
                        preview.orbit_gizmo.update = function() {
                            if (shouldSuspendAnimationNavigationWork() && state.settings.suspend_orbit_gizmo_updates_during_navigation) {
                                if (animation_raycast_patch && animation_raycast_patch.deferredOrbitUpdates) {
                                    animation_raycast_patch.deferredOrbitUpdates.add(item);
                                }
                                return;
                            }
                            return item.original.apply(this, arguments);
                        };
                        orbitItems.push(item);
                    }
                    const controls = preview.controls;
                    if (controls && typeof controls.updateSceneScale === 'function') {
                        const item = { controls, original: controls.updateSceneScale };
                        controls.updateSceneScale = function() {
                            if (shouldSuspendAnimationNavigationWork() && state.settings.defer_scene_scale_during_navigation) {
                                if (animation_raycast_patch && animation_raycast_patch.deferredControls) {
                                    animation_raycast_patch.deferredControls.add(item);
                                }
                                return;
                            }
                            return item.original.apply(this, arguments);
                        };
                        controlsItems.push(item);
                    }
                });
            }
        });
        safe(() => {
            if (typeof document !== 'undefined') {
                ['pointerdown', 'mousedown', 'pointermove', 'mousemove', 'pointerup', 'mouseup', 'click', 'touchstart', 'touchend', 'touchcancel'].forEach(type => {
                    document.addEventListener(type, handleAnimationNavigationEvent, true);
                    cleanups.push(() => document.removeEventListener(type, handleAnimationNavigationEvent, true));
                });
            }
            if (typeof window !== 'undefined') {
                window.addEventListener('blur', handleAnimationNavigationEvent, true);
                cleanups.push(() => window.removeEventListener('blur', handleAnimationNavigationEvent, true));
            }
        });
        animation_raycast_patch = {
            proto,
            original,
            mousemoveOriginal,
            highlightOriginal,
            annotationItems,
            orbitItems,
            controlsItems,
            deferredAnnotations: new Set(),
            deferredOrbitUpdates: new Set(),
            deferredControls: new Set(),
            cleanups
        };
        log('animation raycast patch installed');
    }

    function uninstallAnimationRaycastPatch() {
        if (!animation_raycast_patch) return;
        resetAnimationNavigationState();
        animation_raycast_patch.cleanups.forEach(fn => safe(fn));
        animation_raycast_patch.annotationItems.forEach(item => safe(() => { item.preview.updateAnnotations = item.original; }));
        animation_raycast_patch.orbitItems.forEach(item => safe(() => { item.gizmo.update = item.original; }));
        animation_raycast_patch.controlsItems.forEach(item => safe(() => { item.controls.updateSceneScale = item.original; }));
        safe(() => { animation_raycast_patch.proto.raycast = animation_raycast_patch.original; });
        safe(() => {
            if (animation_raycast_patch.mousemoveOriginal) {
                animation_raycast_patch.proto.mousemove = animation_raycast_patch.mousemoveOriginal;
            }
        });
        safe(() => {
            if (typeof window !== 'undefined' && animation_raycast_patch.highlightOriginal) {
                window.updateCubeHighlights = animation_raycast_patch.highlightOriginal;
            }
        });
        animation_raycast_patch = null;
    }

    function installAsyncPickClickHandler() {
        if (typeof document === 'undefined') return;
        if (async_pick_click_handler_installed) return;
        const suppress = function(e) {
            if (!shouldSuppressAsyncPickOverEvent(e)) return false;
            clearBlockbenchHoverState();
            stopEvent(e);
            return true;
        };
        const handler = function(e) {
            if (suppress(e)) return;
            if (isNativePrecisionToolSelected()) {
                return;
            }
            if ((e.type === 'mousemove' || e.type === 'pointermove') && handlePrecisionToolPointerMove(e)) return;
            if (e.type === 'click' && handlePrecisionToolClick(e)) {
                stopEvent(e);
                return;
            }
            handleAsyncPickNativeTransformPointerDown(e);
            handleAsyncPickMoveEvent(e);
            if (!handleAsyncPickSelectionEvent(e)) return;
            stopEvent(e);
        };
        // document 级捕获：Blockbench/jQuery 的 pointerover/updateCubeHighlights 可能挂在 document/父节点上，
        // 只在 canvas target 上拦截时已经太晚。这里在冒泡链最前面吞掉 preview 里的 over 事件。
        ['mouseover', 'pointerover'].forEach(type => {
            document.addEventListener(type, suppress, { capture: true, passive: false });
            dom_event_cleanups.push(() => document.removeEventListener(type, suppress, { capture: true, passive: false }));
            async_pick_cleanups.push(() => document.removeEventListener(type, suppress, { capture: true, passive: false }));
        });
        const targets = getPreviewCanvases().filter(Boolean);
        ['pointerdown', 'mousedown', 'pointermove', 'mousemove', 'pointerup', 'mouseup', 'click'].forEach(type => {
            targets.forEach(target => safe(() => {
                target.addEventListener(type, handler, { capture: true, passive: false });
                async_pick_cleanups.push(() => target.removeEventListener(type, handler, { capture: true, passive: false }));
            }));
        });
        async_pick_click_handler_installed = true;
    }

    function uninstallAsyncPickClickHandler() {
        async_pick_cleanups.forEach(fn => safe(fn));
        async_pick_cleanups = [];
        async_pick_click_handler_installed = false;
        invalidatePreviewCanvasCache();
    }

    function getPreviewCanvases() {
        // 缓存：热路径会从 isPreviewCanvasEvent 大量调用此函数。
        // querySelectorAll('canvas') 在大模型选中状态下每次成本可观（profile: 占主线程 45%+）。
        // 缓存最长 2s，install/uninstall click handler、optimize/restore 时显式失效。
        const now = nowMs();
        if (cached_preview_canvases && (now - cached_preview_canvases_time) < 2000) {
            return cached_preview_canvases;
        }
        const result = [];
        safe(() => {
            if (typeof Preview !== 'undefined') {
                if (Preview.all) Preview.all.forEach(p => {
                    const c = p && (p.canvas || p.node || p.renderer && p.renderer.domElement);
                    if (c && c.addEventListener) result.push(c);
                });
                if (Preview.selected) {
                    const c = Preview.selected.canvas || Preview.selected.node || (Preview.selected.renderer && Preview.selected.renderer.domElement);
                    if (c && c.addEventListener) result.push(c);
                }
            }
            document.querySelectorAll('canvas').forEach(c => result.push(c));
        });
        cached_preview_canvases = Array.from(new Set(result));
        cached_preview_canvas_set = new Set(cached_preview_canvases);
        cached_preview_canvases_time = now;
        return cached_preview_canvases;
    }

    function installHoverMousemoveSuppressor() {
        if (suppress_hover_mousemove_active || typeof document === 'undefined') return;
        const hardHandler = function(e) {
            if (!state.enabled || !isCubeEditContextActive() || !isSmoothEditOperationMode()) return;
            if (e.__mcmo_synthetic || e.mcmo_synthetic) return;
            if (isNativePrecisionToolSelected()) return;
            if (isNativeTransformInteractionActive()) return;
            const type = e.type;
            if (type !== 'mouseover' && type !== 'pointerover') return;
            stopEvent(e);
        };
        ['mouseover', 'pointerover'].forEach(type => {
            document.addEventListener(type, hardHandler, { capture: true, passive: false });
            dom_event_cleanups.push(() => document.removeEventListener(type, hardHandler, { capture: true, passive: false }));
        });
        const handler = function(e) {
            if (!isPreviewCanvasEvent(e)) return;
            if (state.edit_mode && !isCubeEditContextActive()) return;
            if (isNativePrecisionToolSelected()) {
                return;
            }
            if ((e.type === 'mousemove' || e.type === 'pointermove') && handlePrecisionToolPointerMove(e)) {
                stopEvent(e);
                return;
            }
            if (state.enabled && state.settings.async_pick_enabled && (e.type === 'mousemove' || e.type === 'pointermove')) {
                last_pointer_event = e;
                if (state.edit_mode && isSmoothEditOperationMode() && isCubeEditContextActive() && Number(e.buttons || 0) === 0) {
                    extendSmoothUVSuppressWindow(Math.max(250, Number(state.settings.defer_selection_ui_after_pick_ms) || 120));
                }
            }
            if (!shouldSuppressHoverMouseMove(e)) return;
            // 先更新插件自己的轻量 Hover，再阻断 Blockbench 原生 hover/picking。
            // 否则 suppressor 使用 stopImmediatePropagation 后，后安装的 async-pick pointermove 监听收不到事件，
            // 表现为“优化完后必须先点一下才出现绿色 Box”。
            if (state.enabled && state.settings.async_pick_enabled && (e.type === 'mousemove' || e.type === 'pointermove') && Number(e.buttons || 0) === 0) {
                updateLightweightHoverHighlightNow(e, isHoverRecoveryActive());
            }
            if ((e.type === 'mousemove' || e.type === 'pointermove') && state.edit_mode && isSmoothEditOperationMode() && isCubeEditContextActive() && Number(e.buttons || 0) !== 0) {
                return;
            }
            // 捕获阶段阻断 Blockbench preview mousemove/pointermove 的 hover/picking。
            // 只拦截未按键移动，因此不会影响直接拖动视角。
            clearBlockbenchHoverState();
            if (Number(e.buttons || 0) !== 0 && state.settings.synthetic_drag_move && !e.__mcmo_synthetic && !e.mcmo_synthetic) {
                scheduleSyntheticDragMove(e);
            }
            stopEvent(e);
        };
        const targets = getPreviewCanvases().filter(Boolean);
        ['mousemove', 'pointermove', 'mouseover', 'pointerover', 'mouseup', 'pointerup'].forEach(type => {
            targets.forEach(target => {
                safe(() => {
                    target.addEventListener(type, handler, { capture: true, passive: false });
                    dom_event_cleanups.push(() => target.removeEventListener(type, handler, { capture: true, passive: false }));
                });
            });
        });
        suppress_hover_mousemove_active = true;
        log('hover mousemove/pointermove suppressor installed on', targets.length, 'targets');
    }

    function uninstallHoverMousemoveSuppressor() {
        dom_event_cleanups.forEach(fn => safe(fn));
        dom_event_cleanups = [];
        suppress_hover_mousemove_active = false;
        invalidatePreviewCanvasCache();
    }
