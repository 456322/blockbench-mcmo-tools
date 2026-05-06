    function makeInvisibleMaterialArray(mesh) {
        const THREE = getTHREE();
        if (!THREE) return null;
        const old = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const count = Math.max(old.length, 1);
        const arr = [];
        for (let i = 0; i < count; i++) {
            arr.push(new THREE.MeshBasicMaterial({ visible: false, transparent: true, opacity: 0, depthWrite: false }));
        }
        return Array.isArray(mesh.material) ? arr : arr[0];
    }

    function hideCube(cube) {
        if (!cube || !cube.mesh) return;
        const mode = state.settings.hide_mode;
        const rs = ensureRenderState(cube, mode);
        if (!rs) return;

        if (mode === 'detach') {
            forceDetachCube(cube);
        } else if (mode === 'empty_geometry') {
            // 保留原 geometry attributes，避免 Blockbench updateHighlight 读取 attribute.array 时报错；
            // 同时把 drawRange 设为 0、禁用显示/raycast。如果开启 detach_empty_geometry_meshes，
            // 还会从 scene graph 移除，避免大量 invisible Object3D 在相机移动时被遍历。
            protectDetachedMesh(cube.mesh);
            if (cube.mesh.geometry && cube.mesh.geometry.setDrawRange) {
                cube.mesh.geometry.setDrawRange(0, 0);
            }
            cube.mesh.visible = false;
            if (state.settings.detach_empty_geometry_meshes) {
                forceDetachCube(cube);
            }
        } else if (mode === 'material') {
            cube.mesh.material = makeInvisibleMaterialArray(cube.mesh);
            cube.mesh.visible = true;
        } else {
            cube.mesh.visible = false;
        }
        state.hidden_cubes.add(cube);
        mcmo_restored_cubes.delete(cube);
    }

    function hideCubes(cubes) {
        cubes.forEach(hideCube);
        updateView();
    }

    function restoreCube(cube) {
        if (!cube) return;
        const rs = render_state_map.get(cube);
        if (!rs) return;

        const mesh = cube.mesh || rs.mesh;
        if (mesh) {
            if (rs.raycast) mesh.raycast = rs.raycast;
            if (mesh.userData) {
                delete mesh.userData.mcmo_original_cube_detached;
                delete mesh.userData.ignore_raycast;
                delete mesh.userData.no_raycast;
            }
            if (rs.geometry && mesh.geometry !== rs.geometry) mesh.geometry = rs.geometry;
            if (rs.drawRange && mesh.geometry && mesh.geometry.setDrawRange) {
                mesh.geometry.setDrawRange(rs.drawRange.start, rs.drawRange.count);
            }
            mesh.material = rs.material;
            mesh.visible = rs.visible;
            if ((rs.hide_mode === 'detach' || rs.hide_mode === 'empty_geometry') && rs.parent && mesh.parent !== rs.parent) {
                // 尽量恢复到原 parent；index 精确插回意义不大，Blockbench 后续刷新会重排
                rs.parent.add(mesh);
            }
        }
        state.hidden_cubes.delete(cube);
        if (state.enabled) mcmo_restored_cubes.add(cube);
        render_state_map.delete(cube);
    }

    function restoreAllCubes() {
        disposeSelectionPreviewMesh();
        Array.from(state.hidden_cubes).forEach(restoreCube);
        state.hidden_cubes.clear();
        mcmo_restored_cubes.clear();
        updateView();
    }

    function disposeSelectionPreviewMesh() {
        if (selection_preview_mesh) {
            safe(() => {
                if (selection_preview_mesh.parent) selection_preview_mesh.parent.remove(selection_preview_mesh);
                if (selection_preview_mesh.geometry && selection_preview_mesh.geometry.dispose) selection_preview_mesh.geometry.dispose();
                if (selection_preview_mesh.userData && selection_preview_mesh.userData.mcmo_edge) {
                    const edge = selection_preview_mesh.userData.mcmo_edge;
                    if (edge.parent) edge.parent.remove(edge);
                    if (edge.geometry && edge.geometry.dispose) edge.geometry.dispose();
                    if (edge.material && edge.material.dispose) edge.material.dispose();
                }
                // material 引用来自 Blockbench/cube.mesh，不由插件释放
            });
        }
        selection_preview_mesh = null;
        selection_preview_cubes.clear();
    }

    function setSelectionPreviewVisible(visible) {
        if (selection_preview_mesh) selection_preview_mesh.visible = !!visible;
    }

    function isSelectionPreviewVisualLayerActive() {
        return !!(selection_preview_mesh && selection_preview_mesh.userData && selection_preview_mesh.userData.mcmo_selection_preview);
    }

    function getSelectionPreviewMaterialIndex(material, materials, materialIndexByKey) {
        const key = getMaterialKey(material);
        if (materialIndexByKey.has(key)) return materialIndexByKey.get(key);
        const idx = materials.length;
        materials.push(material);
        materialIndexByKey.set(key, idx);
        return idx;
    }

    function appendSelectionPreviewTriangle(source, ia, ib, ic, matrixWorld, normalMatrix, bucket) {
        appendVertex(source, ia, matrixWorld, normalMatrix, bucket);
        appendVertex(source, ib, matrixWorld, normalMatrix, bucket);
        appendVertex(source, ic, matrixWorld, normalMatrix, bucket);
    }

    function buildSelectionPreviewBoxMesh(cubes) {
        const THREE = getTHREE();
        const scene = getPreviewScene();
        if (!THREE || !scene || !cubes || !cubes.length) return null;
        const box = new THREE.Box3();
        let valid = false;
        cubes.forEach(cube => safe(() => {
            if (!cube || !cube.mesh || !cube.mesh.geometry) return;
            updateCubeMeshWorldMatrix(cube);
            const geo = cube.mesh.geometry;
            if (!geo.boundingBox && geo.computeBoundingBox) geo.computeBoundingBox();
            if (!geo.boundingBox) return;
            box.union(geo.boundingBox.clone().applyMatrix4(cube.mesh.matrixWorld));
            valid = true;
        }));
        if (!valid || (box.isEmpty && box.isEmpty())) return null;
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const geo = new THREE.BoxGeometry(Math.max(0.001, size.x), Math.max(0.001, size.y), Math.max(0.001, size.z));
        const mat = new THREE.MeshBasicMaterial({ color: 0x33ff66, transparent: true, opacity: 0.22, depthWrite: false });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = 'MCMO Selection Preview Box';
        mesh.position.copy(center);
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        makeProxyMeshNonInteractive(mesh);
        scene.add(mesh);
        return mesh;
    }

    function buildSelectionPreviewMesh(cubes) {
        const THREE = getTHREE();
        const scene = getPreviewScene();
        if (!THREE || !scene || !cubes || !cubes.length) return null;
        cubes = cubes.filter(c => c && c.mesh && c.mesh.geometry);
        if (!cubes.length) return null;
        // 超过上限时不再退化为 Box。Box 会让用户误以为选中 Cube 丢失了贴图/形状。
        // 直接返回 null，让调用方保留真实 Cube 可见，宁可稍慢也不显示错误外观。
        if (cubes.length > SELECTION_PREVIEW_LIMIT) return null;

        const materials = [];
        const materialIndexByKey = new Map();
        const buckets = [];
        const normalMatrix = new THREE.Matrix3();

        cubes.forEach(cube => safe(() => {
            const mesh = cube.mesh;
            const geometry = mesh && mesh.geometry;
            if (!geometry || !geometry.attributes || !geometry.attributes.position) return;
            const materialSource = getOriginalMaterial(cube) || mesh.material;
            const sourceMaterials = Array.isArray(materialSource) ? materialSource : [materialSource];
            if (!sourceMaterials.length || !sourceMaterials[0]) return;
            updateCubeMeshWorldMatrix(cube);
            normalMatrix.getNormalMatrix(mesh.matrixWorld);
            const index = geometry.index;
            const groups = geometry.groups && geometry.groups.length
                ? geometry.groups
                : [{ start: 0, count: index ? index.count : geometry.attributes.position.count, materialIndex: 0 }];

            groups.forEach(group => {
                const material = sourceMaterials[group.materialIndex || 0] || sourceMaterials[0];
                if (!material) return;
                const mi = getSelectionPreviewMaterialIndex(material, materials, materialIndexByKey);
                if (!buckets[mi]) buckets[mi] = { positions: [], normals: [], uvs: [], colors: [] };
                const bucket = buckets[mi];
                const start = group.start || 0;
                const count = group.count || 0;
                const end = start + count;
                for (let i = start; i + 2 < end; i += 3) {
                    const ia = index ? index.getX(i) : i;
                    const ib = index ? index.getX(i + 1) : i + 1;
                    const ic = index ? index.getX(i + 2) : i + 2;
                    appendSelectionPreviewTriangle(geometry, ia, ib, ic, mesh.matrixWorld, normalMatrix, bucket);
                }
            });
        }));

        const positions = [], normals = [], uvs = [], colors = [];
        const geo = new THREE.BufferGeometry();
        buckets.forEach((bucket, materialIndex) => {
            if (!bucket || !bucket.positions.length) return;
            const start = positions.length / 3;
            positions.push(...bucket.positions);
            if (bucket.normals.length === bucket.positions.length) normals.push(...bucket.normals);
            if (bucket.uvs.length === bucket.positions.length / 3 * 2) uvs.push(...bucket.uvs);
            if (bucket.colors.length === bucket.positions.length) colors.push(...bucket.colors);
            geo.addGroup(start, bucket.positions.length / 3, materialIndex);
        });
        if (!positions.length) {
            geo.dispose && geo.dispose();
            return null;
        }
        geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        if (normals.length === positions.length) geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
        else geo.computeVertexNormals();
        if (uvs.length === positions.length / 3 * 2) geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        if (colors.length === positions.length) geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        geo.computeBoundingBox();
        geo.computeBoundingSphere();

        const mesh = new THREE.Mesh(geo, materials.length === 1 ? materials[0] : materials);
        mesh.name = 'MCMO Selection Preview Mesh';
        mesh.frustumCulled = !!state.settings.frustum_culled;
        // selection preview 在当前架构里只承担“视觉连续层”，不是元素语义层。
        // 它可以在实验性 fast-move 路径下被临时移动，但默认不参与选择、编辑、拾取真值。
        mesh.matrixAutoUpdate = true;
        mesh.updateMatrix();
        makeProxyMeshNonInteractive(mesh);
        mesh.userData.mcmo_selection_preview = true;
        scene.add(mesh);
        return mesh;
    }

    function rebuildSelectionPreviewForCubes(cubes) {
        if (!state.enabled) return;
        const nextSet = new Set((cubes || []).filter(c => c && c.mesh));
        const previous = Array.from(selection_preview_cubes || []);
        disposeSelectionPreviewMesh();
        cubes = Array.from(nextSet);
        previous.forEach(cube => {
            if (!cube || nextSet.has(cube) || state.hidden_cubes.has(cube)) return;
            if (render_state_map.has(cube)) hideCube(cube);
        });
        if (!cubes.length) return;
        const mesh = buildSelectionPreviewMesh(cubes);
        if (!mesh) {
            // 构建失败或超过阈值时绝不能隐藏真实 Cube，否则会出现“选中的 Cube 不可见”。
            selection_preview_cubes.clear();
            cubes.forEach(cube => safe(() => {
                if (!cube || !cube.mesh || state.hidden_cubes.has(cube)) return;
                cube.mesh.visible = true;
            }));
            return;
        }
        cubes.forEach(c => selection_preview_cubes.add(c));
        selection_preview_mesh = mesh;
        cubes.forEach(cube => safe(() => { if (cube && cube.mesh) cube.mesh.visible = false; }));
    }

    function rebuildSelectionPreviewForCurrentSelection() {
        if (!state.enabled) return;
        if (!state.settings.fast_move_proxy_enabled) {
            // 兼容优先：默认不在普通选择路径上维护 selection preview。
            // 真实恢复的 Cube 直接交给 Blockbench 原生显示与编辑，避免再次引入“代理看起来像真值”的耦合。
            disposeSelectionPreviewMesh();
            return;
        }
        const cubes = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
        if (!cubes.length) {
            const previous = Array.from(selection_preview_cubes || []);
            disposeSelectionPreviewMesh();
            previous.forEach(cube => {
                if (!cube || state.hidden_cubes.has(cube)) return;
                if (render_state_map.has(cube)) hideCube(cube);
            });
            return;
        }
        rebuildSelectionPreviewForCubes(cubes);
        markChunksForCubes(cubes);
        rebuildDirtyChunkMeshesPreserveRestored(cubes, true);
    }

    function disposeOptimizedMeshes() {
        disposeSelectionPreviewMesh();
        disposeMCMOVertexSnapPoints();
        state.optimized_meshes.forEach(mesh => {
            safe(() => {
                if (mesh.parent) mesh.parent.remove(mesh);
                if (mesh.userData && mesh.userData.mcmo_box) {
                    const box = mesh.userData.mcmo_box;
                    if (box.parent) box.parent.remove(box);
                    if (box.geometry) box.geometry.dispose();
                    if (box.material) box.material.dispose();
                    delete mesh.userData.mcmo_box;
                }
                if (mesh.geometry) mesh.geometry.dispose();
                // material 是原 Blockbench 材质引用，不 dispose
            });
        });
        state.optimized_meshes = [];
        state.chunks.forEach(chunk => chunk.meshes = []);
        updateView();
    }

    function appendVertex(source, vertexIndex, matrixWorld, normalMatrix, bucket) {
        const THREE = getTHREE();
        const pos = source.attributes.position;
        const normal = source.attributes.normal;
        const uv = source.attributes.uv;
        const color = source.attributes.color;

        const v = new THREE.Vector3(pos.getX(vertexIndex), pos.getY(vertexIndex), pos.getZ(vertexIndex));
        v.applyMatrix4(matrixWorld);
        bucket.positions.push(v.x, v.y, v.z);

        if (normal) {
            const n = new THREE.Vector3(normal.getX(vertexIndex), normal.getY(vertexIndex), normal.getZ(vertexIndex));
            n.applyMatrix3(normalMatrix).normalize();
            bucket.normals.push(n.x, n.y, n.z);
        }
        if (uv) bucket.uvs.push(uv.getX(vertexIndex), uv.getY(vertexIndex));
        if (color) bucket.colors.push(color.getX(vertexIndex), color.getY(vertexIndex), color.getZ(vertexIndex));
    }

    function appendGeometryGroup(geometry, group, matrixWorld, normalMatrix, bucket) {
        if (!geometry || !geometry.attributes || !geometry.attributes.position) return;
        const index = geometry.index;
        const position = geometry.attributes.position;
        const start = group ? group.start : 0;
        const count = group ? group.count : (index ? index.count : position.count);
        const end = start + count;
        for (let i = start; i < end; i++) {
            appendVertex(geometry, index ? index.getX(i) : i, matrixWorld, normalMatrix, bucket);
        }
    }

    function prepareChunkBakeContext(chunk) {
        const THREE = getTHREE();
        if (!THREE) return null;
        if (isDisplayModeActive()) {
            const modelRoot = safe(() => typeof Project !== 'undefined' && Project.model_3d, null);
            if (modelRoot && modelRoot.matrixWorld) {
                safe(() => {
                    if (typeof modelRoot.updateWorldMatrix === 'function') modelRoot.updateWorldMatrix(true, false);
                    else if (typeof modelRoot.updateMatrixWorld === 'function') modelRoot.updateMatrixWorld(false);
                });
                return {
                    parent: modelRoot,
                    parentInverse: modelRoot.matrixWorld.clone().invert(),
                    tmpBakeMatrix: new THREE.Matrix4(),
                    tmpNormalMatrix: new THREE.Matrix3(),
                    display_mode: true
                };
            }
        }
        if (!chunk || !chunk.animation_proxy || !chunk.parent) return null;
        const parent = chunk.parent;
        safe(() => {
            if (typeof parent.updateWorldMatrix === 'function') {
                parent.updateWorldMatrix(true, false);
            } else if (typeof parent.updateMatrixWorld === 'function') {
                parent.updateMatrixWorld(false);
            }
        });
        return {
            parent,
            parentInverse: parent.matrixWorld.clone().invert(),
            tmpBakeMatrix: new THREE.Matrix4(),
            tmpNormalMatrix: new THREE.Matrix3()
        };
    }

    function getCubeBuildWorldMatrix(cube, mesh, bakeContext) {
        if (!mesh) return null;
        if (bakeContext && bakeContext.parent && mesh.matrix && mesh.matrixWorld) {
            const rs = render_state_map.get(cube);
            const parent = mesh.parent || (rs && rs.parent);
            if (parent === bakeContext.parent && bakeContext.parent.matrixWorld) {
                safe(() => mesh.updateMatrix && mesh.updateMatrix());
                mesh.matrixWorld.multiplyMatrices(bakeContext.parent.matrixWorld, mesh.matrix);
                return mesh.matrixWorld;
            }
        }
        return updateCubeMeshWorldMatrix(cube);
    }

    function getChunkBakeMatrix(chunk, cube, mesh, bakeContext) {
        const worldMatrix = getCubeBuildWorldMatrix(cube, mesh, bakeContext);
        if (bakeContext && bakeContext.parentInverse && worldMatrix) {
            return bakeContext.tmpBakeMatrix.copy(bakeContext.parentInverse).multiply(worldMatrix);
        }
        return worldMatrix || (mesh && mesh.matrixWorld);
    }

    function getChunkNormalMatrix(matrix, bakeContext) {
        const THREE = getTHREE();
        const normalMatrix = bakeContext && bakeContext.tmpNormalMatrix || new THREE.Matrix3();
        if (matrix) normalMatrix.getNormalMatrix(matrix);
        return normalMatrix;
    }

    function makeProxyMeshNonInteractive(mesh) {
        if (!mesh || !state.settings.disable_proxy_raycast) return;
        // Blockbench/Three 在鼠标移动时可能对场景 Mesh 做 raycast。
        // 对一个巨大的合并 BufferGeometry raycast 会遍历大量三角形，导致鼠标悬停时 FPS 掉到个位数。
        // 优化代理只负责显示，不负责选择，因此禁用 raycast。
        mesh.raycast = function() {};
        mesh.userData.ignore_raycast = true;
        mesh.userData.no_raycast = true;
        mesh.userData.mcmo_non_interactive = true;
    }

    function freezeStaticProxyMatrix(mesh) {
        if (!mesh || mesh.userData && mesh.userData.mcmo_animation_proxy) return;
        const originalUpdateMatrixWorld = mesh.updateMatrixWorld;
        mesh.matrixAutoUpdate = false;
        safe(() => mesh.updateMatrix && mesh.updateMatrix());
        safe(() => {
            if (mesh.parent && mesh.parent.matrixWorld && mesh.matrixWorld) {
                mesh.matrixWorld.multiplyMatrices(mesh.parent.matrixWorld, mesh.matrix);
            } else if (mesh.matrixWorld && mesh.matrix) {
                mesh.matrixWorld.copy(mesh.matrix);
            }
        });
        mesh.matrixWorldNeedsUpdate = false;
        mesh.updateMatrixWorld = function() {
            if (this.matrixWorldNeedsUpdate) {
                if (this.parent && this.parent.matrixWorld) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
                else this.matrixWorld.copy(this.matrix);
                this.matrixWorldNeedsUpdate = false;
            }
            const children = this.children || [];
            for (let i = 0; i < children.length; i++) {
                if (children[i] && typeof children[i].updateMatrixWorld === 'function') {
                    children[i].updateMatrixWorld(false);
                }
            }
        };
        mesh.userData.mcmo_original_updateMatrixWorld = originalUpdateMatrixWorld;
        mesh.userData.mcmo_static_matrix_world = true;
    }

    function qn(n) {
        return Math.round(n * 100000) / 100000;
        // 量化坐标，避免 1.0000000002 造成贴合面无法匹配
        return Math.round(n * 100000) / 100000;
    }

    function vertexKey(v) {
        return qn(v.x) + ',' + qn(v.y) + ',' + qn(v.z);
    }

    function trianglePointCompare(ax, ay, az, bx, by, bz) {
        if (ax !== bx) return ax - bx;
        if (ay !== by) return ay - by;
        return az - bz;
    }

    function triangleKey(a, b, c) {
        let ax = Math.round(a.x * 100000), ay = Math.round(a.y * 100000), az = Math.round(a.z * 100000);
        let bx = Math.round(b.x * 100000), by = Math.round(b.y * 100000), bz = Math.round(b.z * 100000);
        let cx = Math.round(c.x * 100000), cy = Math.round(c.y * 100000), cz = Math.round(c.z * 100000);
        let tx, ty, tz;
        if (trianglePointCompare(ax, ay, az, bx, by, bz) > 0) {
            tx = ax; ty = ay; tz = az; ax = bx; ay = by; az = bz; bx = tx; by = ty; bz = tz;
        }
        if (trianglePointCompare(bx, by, bz, cx, cy, cz) > 0) {
            tx = bx; ty = by; tz = bz; bx = cx; by = cy; bz = cz; cx = tx; cy = ty; cz = tz;
        }
        if (trianglePointCompare(ax, ay, az, bx, by, bz) > 0) {
            tx = ax; ty = ay; tz = az; ax = bx; ay = by; az = bz; bx = tx; by = ty; bz = tz;
        }
        return ax + ',' + ay + ',' + az + '|' + bx + ',' + by + ',' + bz + '|' + cx + ',' + cy + ',' + cz;
        // 内部贴合面的两个三角形顶点相同但绕序相反；排序后作为同一个 key
        return [vertexKey(a), vertexKey(b), vertexKey(c)].sort().join('|');
    }

    function readTransformedVertex(geometry, vertexIndex, matrixWorld, normalMatrix) {
        const THREE = getTHREE();
        const pos = geometry.attributes.position;
        const normal = geometry.attributes.normal;
        const uv = geometry.attributes.uv;
        const v = new THREE.Vector3(pos.getX(vertexIndex), pos.getY(vertexIndex), pos.getZ(vertexIndex));
        v.applyMatrix4(matrixWorld);
        let n = null;
        if (normal) {
            n = new THREE.Vector3(normal.getX(vertexIndex), normal.getY(vertexIndex), normal.getZ(vertexIndex));
            n.applyMatrix3(normalMatrix).normalize();
        }
        return {
            p: v,
            n,
            uv: uv ? [uv.getX(vertexIndex), uv.getY(vertexIndex)] : null
        };
    }

    function pushTriangleToBucket(bucket, tri) {
        for (let i = 0; i < 3; i++) {
            const v = tri.vertices[i];
            bucket.positions.push(v.p.x, v.p.y, v.p.z);
            if (v.n) bucket.normals.push(v.n.x, v.n.y, v.n.z);
            if (v.uv) bucket.uvs.push(v.uv[0], v.uv[1]);
        }
    }

    function buildCulledMeshesForChunk(chunk) {
        const THREE = getTHREE();
        if (!THREE) throw new Error('THREE 不存在');

        const triangles = [];
        const duplicates = new Map();
        const bakeContext = prepareChunkBakeContext(chunk);
        chunk.cubes.forEach(cube => {
            const mesh = cube.mesh;
            if (!mesh || !mesh.geometry) return;
            const geometry = mesh.geometry;
            if (!geometry.attributes || !geometry.attributes.position) return;

            const materialSource = getOriginalMaterial(cube);
            const materials = Array.isArray(materialSource) ? materialSource : [materialSource];
            if (!materials.length || !materials[0]) return;

            const bakeMatrix = getChunkBakeMatrix(chunk, cube, mesh, bakeContext);
            const normalMatrix = getChunkNormalMatrix(bakeMatrix, bakeContext);

            const index = geometry.index;
            const groups = geometry.groups && geometry.groups.length
                ? geometry.groups
                : [{ start: 0, count: index ? index.count : geometry.attributes.position.count, materialIndex: 0 }];

            groups.forEach(group => {
                const material = materials[group.materialIndex || 0] || materials[0];
                if (!material) return;
                const start = group.start || 0;
                const count = group.count || 0;
                const end = start + count;

                // 按三角形读取。正常 cube 面都是两个三角形。
                for (let i = start; i + 2 < end; i += 3) {
                    const ia = index ? index.getX(i) : i;
                    const ib = index ? index.getX(i + 1) : i + 1;
                    const ic = index ? index.getX(i + 2) : i + 2;
                    const a = readTransformedVertex(geometry, ia, bakeMatrix, normalMatrix);
                    const b = readTransformedVertex(geometry, ib, bakeMatrix, normalMatrix);
                    const c = readTransformedVertex(geometry, ic, bakeMatrix, normalMatrix);
                    const key = triangleKey(a.p, b.p, c.p);
                    const tri = { key, material, vertices: [a, b, c] };
                    triangles.push(tri);
                    duplicates.set(key, (duplicates.get(key) || 0) + 1);
                }
            });
        });

        const buckets = new Map();
        let culled = 0;
        triangles.forEach(tri => {
            if ((duplicates.get(tri.key) || 0) > 1) {
                culled++;
                return;
            }
            const key = getMaterialKey(tri.material);
            if (!buckets.has(key)) {
                buckets.set(key, { material: tri.material, positions: [], normals: [], uvs: [] });
            }
            pushTriangleToBucket(buckets.get(key), tri);
        });
        chunk.culled_triangles = culled;

        const meshes = [];
        buckets.forEach(bucket => {
            if (!bucket.positions.length) return;
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
            if (bucket.normals.length === bucket.positions.length) {
                geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3));
            } else {
                geo.computeVertexNormals();
            }
            if (bucket.uvs.length === bucket.positions.length / 3 * 2) {
                geo.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2));
            }
            geo.computeBoundingBox();
            geo.computeBoundingSphere();
            const mesh = new THREE.Mesh(geo, bucket.material);
            mesh.name = 'MCMO Culled Chunk Mesh - ' + chunk.name;
            mesh.frustumCulled = !!state.settings.frustum_culled;
            mesh.matrixAutoUpdate = false;
            mesh.updateMatrix();
            mesh.userData.mcmo_animation_proxy = !!(chunk && chunk.animation_proxy);
            makeProxyMeshNonInteractive(mesh);
            freezeStaticProxyMatrix(mesh);
            if (!mesh.userData.mcmo_animation_proxy) createLODBoxForMesh(mesh);
            mesh.userData.mcmo_optimized = true;
            mesh.userData.mcmo_chunk_id = chunk.id;
            mesh.userData.mcmo_build_mode = 'culled_faces';
            mesh.userData.mcmo_rendered_cubes = new Set(chunk.cubes);
            meshes.push(mesh);
        });
        return meshes;
    }

    function buildMeshesForChunk(chunk) {
        if (state.settings.build_mode === 'culled_faces') {
            return buildCulledMeshesForChunk(chunk);
        }

        const THREE = getTHREE();
        if (!THREE) throw new Error('THREE 不存在');
        const buckets = new Map();
        const bakeContext = prepareChunkBakeContext(chunk);

        chunk.cubes.forEach(cube => {
            const mesh = cube.mesh;
            if (!mesh || !mesh.geometry) return;
            const geometry = mesh.geometry;
            const materialSource = getOriginalMaterial(cube);
            const materials = Array.isArray(materialSource) ? materialSource : [materialSource];
            if (!materials.length || !materials[0]) return;

            const bakeMatrix = getChunkBakeMatrix(chunk, cube, mesh, bakeContext);
            const normalMatrix = getChunkNormalMatrix(bakeMatrix, bakeContext);

            const groups = geometry.groups && geometry.groups.length
                ? geometry.groups
                : [{ start: 0, count: geometry.index ? geometry.index.count : geometry.attributes.position.count, materialIndex: 0 }];

            groups.forEach(group => {
                const material = materials[group.materialIndex || 0] || materials[0];
                if (!material) return;
                const key = getMaterialKey(material);
                if (!buckets.has(key)) {
                    buckets.set(key, { material, positions: [], normals: [], uvs: [], colors: [] });
                }
                appendGeometryGroup(geometry, group, bakeMatrix, normalMatrix, buckets.get(key));
            });
        });

        const meshes = [];
        buckets.forEach(bucket => {
            if (!bucket.positions.length) return;
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
            if (bucket.normals.length === bucket.positions.length) {
                geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3));
            } else {
                geo.computeVertexNormals();
            }
            if (bucket.uvs.length === bucket.positions.length / 3 * 2) {
                geo.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2));
            }
            if (bucket.colors.length === bucket.positions.length) {
                geo.setAttribute('color', new THREE.Float32BufferAttribute(bucket.colors, 3));
            }
            geo.computeBoundingBox();
            geo.computeBoundingSphere();

            const mesh = new THREE.Mesh(geo, bucket.material);
            mesh.name = 'MCMO Chunk Mesh - ' + chunk.name;
            mesh.frustumCulled = !!state.settings.frustum_culled;
            mesh.matrixAutoUpdate = false;
            mesh.updateMatrix();
            mesh.userData.mcmo_animation_proxy = !!(chunk && chunk.animation_proxy);
            makeProxyMeshNonInteractive(mesh);
            freezeStaticProxyMatrix(mesh);
            if (!mesh.userData.mcmo_animation_proxy) createLODBoxForMesh(mesh);
            mesh.userData.mcmo_optimized = true;
            mesh.userData.mcmo_chunk_id = chunk.id;
            mesh.userData.mcmo_rendered_cubes = new Set(chunk.cubes);
            meshes.push(mesh);
        });
        return meshes;
    }
