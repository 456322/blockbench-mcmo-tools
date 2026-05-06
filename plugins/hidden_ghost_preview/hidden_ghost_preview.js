(function() {
    'use strict';

    const PLUGIN_ID = 'hidden_ghost_preview';
    const VERSION = '0.2.0';

    let actions = [];
    let listeners = [];
    let dom_event_cleanups = [];
    let ghost_group = null;
    let ghost_edge_material = null;
    let ghost_cache = new Map();
    let batch_ghost_cache = new Map();
    let visible_ghost_entries = new Set();
    let cache_rebuild_timer = null;
    let refresh_raf = null;
    let batch_build_task = null;
    let hover_node = null;
    let hover_signature = '';
    let cache_signature = '';
    let cache_version = 0;
    let cache_dirty = true;

    const state = {
        enabled: true,
        settings: {
            opacity: 0.34,
            edge_color: 0x66ccff,
            show_edges: false,
            edge_opacity: 0.12,
            max_cubes: 6000,
            batch_threshold: 80,
            batch_cache_limit: 8,
            batch_build_budget_ms: 8,
            prebuild_cube_limit: 0,
            cache_rebuild_ms: 80,
            depth_write: false,
            depth_test: true,
            only_hidden: true
        }
    };

    function safe(fn, fallback) {
        try {
            return fn();
        } catch (err) {
            console.warn('[Hidden Ghost Preview]', err);
            return fallback;
        }
    }

    function quick(message, time) {
        if (typeof Blockbench !== 'undefined' && Blockbench.showQuickMessage) {
            Blockbench.showQuickMessage(message, time || 2200);
        } else {
            console.log('[Hidden Ghost Preview]', message);
        }
    }

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function addListener(event, callback) {
        if (typeof Blockbench !== 'undefined' && Blockbench.on) {
            safe(() => Blockbench.on(event, callback));
            listeners.push({event, callback});
        }
    }

    function removeListeners() {
        if (typeof Blockbench !== 'undefined' && Blockbench.removeListener) {
            listeners.forEach(listener => safe(() => Blockbench.removeListener(listener.event, listener.callback)));
        }
        listeners = [];
    }

    function requestRender() {
        safe(() => {
            if (typeof Preview !== 'undefined' && Array.isArray(Preview.all)) {
                Preview.all.forEach(preview => preview && preview.render && preview.render());
            }
        });
    }

    function scheduleFrameRefresh() {
        if (refresh_raf || !state.enabled || !hover_node) return;
        refresh_raf = requestAnimationFrame(() => {
            refresh_raf = null;
            rebuildGhosts(true);
        });
    }

    function getRootSceneFromObject(object) {
        let current = object;
        while (current && current.parent) current = current.parent;
        return current && current.isScene ? current : null;
    }

    function getPreviewScene() {
        if (typeof Preview !== 'undefined') {
            if (Preview.selected && Preview.selected.scene) return Preview.selected.scene;
            if (Preview.scene) return Preview.scene;
        }
        if (typeof Canvas !== 'undefined' && Canvas.scene) return Canvas.scene;
        if (typeof Project !== 'undefined' && Project.model_3d) return getRootSceneFromObject(Project.model_3d);
        if (typeof Cube !== 'undefined' && Array.isArray(Cube.all)) {
            const cube = Cube.all.find(item => item && item.mesh);
            if (cube) return getRootSceneFromObject(cube.mesh);
        }
        return null;
    }

    function ensureEdgeMaterial() {
        if (typeof THREE === 'undefined') return false;
        if (!ghost_edge_material) {
            ghost_edge_material = new THREE.LineBasicMaterial({
                color: state.settings.edge_color,
                transparent: true,
                opacity: state.settings.edge_opacity,
                depthWrite: false,
                depthTest: state.settings.depth_test
            });
        }
        ghost_edge_material.color.setHex(state.settings.edge_color);
        ghost_edge_material.opacity = state.settings.edge_opacity;
        ghost_edge_material.depthTest = !!state.settings.depth_test;
        ghost_edge_material.needsUpdate = true;
        return true;
    }

    function ensureGhostGroup() {
        if (typeof THREE === 'undefined') return null;
        const scene = getPreviewScene();
        if (!scene) return null;
        if (!ghost_group) {
            ghost_group = new THREE.Group();
            ghost_group.name = 'Hidden Ghost Preview';
            ghost_group.userData.hidden_ghost_preview = true;
            ghost_group.raycast = function() {};
        }
        if (ghost_group.parent !== scene) {
            if (ghost_group.parent) ghost_group.parent.remove(ghost_group);
            scene.add(ghost_group);
        }
        return ghost_group;
    }

    function disposeMaterial(material) {
        if (Array.isArray(material)) {
            material.forEach(item => item && item.dispose && item.dispose());
        } else if (material && material.dispose) {
            material.dispose();
        }
    }

    function disposeGhostChild(child) {
        if (!child) return;
        if (child.children) child.children.slice().forEach(disposeGhostChild);
        if (child.geometry && child.userData && child.userData.dispose_geometry && child.geometry.dispose) child.geometry.dispose();
        if (child.material && child.userData && child.userData.dispose_material) disposeMaterial(child.material);
    }

    function disposeGhostEntry(entry) {
        if (!entry) return;
        if (entry.mesh && entry.mesh.parent) entry.mesh.parent.remove(entry.mesh);
        if (entry.edges && entry.edges.parent) entry.edges.parent.remove(entry.edges);
        disposeGhostChild(entry.mesh);
        disposeGhostChild(entry.edges);
    }

    function cancelBatchBuildTask() {
        if (batch_build_task) batch_build_task.cancelled = true;
        batch_build_task = null;
    }

    function clearBatchGhostCache() {
        cancelBatchBuildTask();
        batch_ghost_cache.forEach(disposeGhostEntry);
        batch_ghost_cache.clear();
    }

    function clearGhostCache() {
        ghost_cache.forEach(disposeGhostEntry);
        ghost_cache.clear();
        clearBatchGhostCache();
        visible_ghost_entries.clear();
        cache_dirty = true;
        cache_signature = '';
        cache_version++;
        hover_signature = '';
    }

    function hideVisibleGhostEntries() {
        visible_ghost_entries.forEach(entry => {
            if (entry.mesh) entry.mesh.visible = false;
            if (entry.edges) entry.edges.visible = false;
            if (entry.mesh && entry.mesh.parent) entry.mesh.parent.remove(entry.mesh);
            if (entry.edges && entry.edges.parent) entry.edges.parent.remove(entry.edges);
        });
        visible_ghost_entries.clear();
    }

    function clearGhosts() {
        cancelBatchBuildTask();
        if (refresh_raf) {
            cancelAnimationFrame(refresh_raf);
            refresh_raf = null;
        }
        if (ghost_group) {
            hideVisibleGhostEntries();
            if (ghost_group.parent) ghost_group.parent.remove(ghost_group);
        }
        hover_signature = '';
        requestRender();
    }

    function disposeAll() {
        clearTimeout(cache_rebuild_timer);
        cache_rebuild_timer = null;
        clearGhosts();
        clearGhostCache();
        if (ghost_edge_material && ghost_edge_material.dispose) ghost_edge_material.dispose();
        ghost_edge_material = null;
    }

    function isGroupHidden(cube) {
        let parent = cube && cube.parent;
        while (parent) {
            if (typeof Group !== 'undefined' && parent instanceof Group && parent.visibility === false) return true;
            parent = parent.parent;
        }
        return false;
    }

    function shouldGhostCube(cube) {
        if (!cube || !cube.mesh || !cube.mesh.geometry) return false;
        return cube.visibility === false || isGroupHidden(cube);
    }

    function shouldGhostCubeCached(cube, hidden_cache) {
        if (!cube || !cube.mesh || !cube.mesh.geometry) return false;
        if (cube.visibility === false) return true;
        if (!hidden_cache) return isGroupHidden(cube);
        if (hidden_cache.has(cube)) return hidden_cache.get(cube);
        if (cube.parent && hidden_cache.has(cube.parent)) {
            const hidden = hidden_cache.get(cube.parent);
            hidden_cache.set(cube, hidden);
            return hidden;
        }
        let hidden = false;
        let parent = cube.parent;
        const visited = [];
        while (parent) {
            visited.push(parent);
            if (hidden_cache.has(parent)) {
                hidden = hidden_cache.get(parent);
                break;
            }
            if (typeof Group !== 'undefined' && parent instanceof Group && parent.visibility === false) {
                hidden = true;
                break;
            }
            parent = parent.parent;
        }
        visited.forEach(item => hidden_cache.set(item, hidden));
        hidden_cache.set(cube, hidden);
        return hidden;
    }

    function collectHoverCubes(node) {
        if (!node || typeof Cube === 'undefined') return [];
        const cubes = [];
        const limit = Math.max(0, Number(state.settings.max_cubes) || 0);
        const hidden_cache = new Map();

        function addCube(cube) {
            if (!cube || !cube.mesh || !cube.mesh.geometry) return;
            if (limit && cubes.length >= limit) return;
            if (state.settings.only_hidden && !shouldGhostCubeCached(cube, hidden_cache)) return;
            cubes.push(cube);
        }

        if (node instanceof Cube) {
            addCube(node);
        } else if (typeof Group !== 'undefined' && node instanceof Group && typeof node.forEachChild === 'function') {
            node.forEachChild(child => {
                if (child instanceof Cube) addCube(child);
            });
        }
        return cubes;
    }

    function collectCacheableCubes() {
        if (typeof Cube === 'undefined' || !Array.isArray(Cube.all)) return [];
        const cubes = [];
        const max_cubes = Math.max(0, Number(state.settings.max_cubes) || 0);
        const prebuild_limit = Math.max(0, Number(state.settings.prebuild_cube_limit) || 0);
        if (!prebuild_limit) return cubes;
        const limit = max_cubes ? Math.min(max_cubes, prebuild_limit) : prebuild_limit;
        for (const cube of Cube.all) {
            if (!cube || !cube.mesh || !cube.mesh.geometry) continue;
            if (state.settings.only_hidden && !shouldGhostCube(cube)) continue;
            cubes.push(cube);
            if (limit && cubes.length >= limit) break;
        }
        return cubes;
    }

    function updateMeshWorldMatrix(mesh) {
        if (!mesh) return null;
        safe(() => {
            if (mesh.parent && mesh.parent.updateMatrixWorld) mesh.parent.updateMatrixWorld(true);
            if (mesh.updateMatrix) mesh.updateMatrix();
            if (mesh.updateMatrixWorld) mesh.updateMatrixWorld(true);
        });
        return mesh.matrixWorld;
    }

    function getCubeSignature(cubes) {
        const parts = [
            state.enabled ? 1 : 0,
            state.settings.show_edges ? 1 : 0,
            state.settings.only_hidden ? 1 : 0,
            hover_node && hover_node.uuid || '',
            cubes.length
        ];
        cubes.forEach(cube => {
            parts.push(cube.uuid, cube.visibility === false ? 0 : 1, isGroupHidden(cube) ? 0 : 1);
        });
        return parts.join('|');
    }

    function buildCacheSignature(cubes) {
        const parts = [
            state.settings.opacity,
            state.settings.edge_color,
            state.settings.show_edges ? 1 : 0,
            state.settings.edge_opacity,
            state.settings.depth_write ? 1 : 0,
            state.settings.depth_test ? 1 : 0,
            state.settings.only_hidden ? 1 : 0,
            state.settings.max_cubes,
            cubes.length
        ];
        cubes.forEach(cube => {
            const mesh = cube.mesh;
            const geometry = mesh && mesh.geometry;
            const material = mesh && mesh.material;
            parts.push(cube.uuid, cube.visibility === false ? 0 : 1, isGroupHidden(cube) ? 0 : 1);
            if (geometry) {
                parts.push(
                    geometry.uuid || '',
                    geometry.index ? geometry.index.count : 0,
                    geometry.attributes && geometry.attributes.position ? geometry.attributes.position.count : 0
                );
            }
            if (Array.isArray(material)) {
                parts.push(material.map(item => item && [item.uuid, item.opacity, item.transparent, item.map && item.map.uuid].join(':')).join(','));
            } else if (material) {
                parts.push(material.uuid, material.opacity, material.transparent, material.map && material.map.uuid);
            }
        });
        return parts.join('|');
    }

    function getHoverSignature(node, cubes) {
        if (cubes.length >= Math.max(2, Number(state.settings.batch_threshold) || 80)) {
            return [
                'batch',
                cache_version,
                node && node.uuid || '',
                state.settings.only_hidden ? 1 : 0,
                state.settings.show_edges ? 1 : 0,
                cubes.length,
                cubes.map(cube => cube.uuid).join(',')
            ].join('|');
        }
        return getCubeSignature(cubes);
    }

    function getNodeSignature(node, cubes) {
        const parts = [
            'node',
            cache_version,
            node && node.uuid || '',
            state.settings.opacity,
            state.settings.edge_color,
            state.settings.show_edges ? 1 : 0,
            state.settings.edge_opacity,
            state.settings.depth_write ? 1 : 0,
            state.settings.depth_test ? 1 : 0,
            state.settings.only_hidden ? 1 : 0,
            state.settings.max_cubes,
            cubes.length
        ];
        cubes.forEach(cube => parts.push(cube.uuid));
        return parts.join('|');
    }

    function makeNonInteractive(object) {
        if (!object) return object;
        object.raycast = function() {};
        object.userData.hidden_ghost_preview = true;
        object.userData.ignore_raycast = true;
        object.userData.no_raycast = true;
        return object;
    }

    function getSourceMap(source) {
        if (!source) return null;
        if (source.map) return source.map;
        if (source.uniforms && source.uniforms.map && source.uniforms.map.value) return source.uniforms.map.value;
        return null;
    }

    function getSourceColor(source) {
        if (!source) return new THREE.Color(state.settings.edge_color);
        if (source.color && source.color.isColor) return source.color.clone();
        if (source.uniforms && source.uniforms.base && source.uniforms.base.value && source.uniforms.base.value.isColor) {
            return source.uniforms.base.value.clone();
        }
        return new THREE.Color(state.settings.edge_color);
    }

    function makeGhostMaterial(source) {
        const map = getSourceMap(source);
        const color = getSourceColor(source);
        const material = new THREE.MeshLambertMaterial({
            color,
            map: map || null,
            side: source && source.side !== undefined ? source.side : THREE.DoubleSide,
            transparent: true,
            opacity: clamp(state.settings.opacity, 0.02, 0.8),
            depthWrite: !!state.settings.depth_write,
            depthTest: !!state.settings.depth_test,
            alphaTest: source && typeof source.alphaTest === 'number' ? source.alphaTest : 0
        });
        if (source && source.vertexColors) material.vertexColors = source.vertexColors;
        material.wireframe = false;
        material.polygonOffset = true;
        material.polygonOffsetFactor = -1;
        material.polygonOffsetUnits = -1;
        material.needsUpdate = true;
        return material;
    }

    function makeGhostMaterialSource(material) {
        return Array.isArray(material)
            ? material.map(item => makeGhostMaterial(item))
            : makeGhostMaterial(material);
    }

    function getMaterialBucketKey(material) {
        const map = getSourceMap(material);
        const color = getSourceColor(material);
        return [
            map && map.uuid || 'no-map',
            color && color.getHexString ? color.getHexString() : state.settings.edge_color.toString(16),
            material && material.side !== undefined ? material.side : THREE.DoubleSide,
            material && typeof material.alphaTest === 'number' ? material.alphaTest : 0,
            material && material.vertexColors ? 1 : 0
        ].join('|');
    }

    function getGeometryGroups(geometry) {
        if (geometry.groups && geometry.groups.length) return geometry.groups;
        const count = geometry.index ? geometry.index.count : geometry.attributes.position.count;
        return [{start: 0, count, materialIndex: 0}];
    }

    function getSourceMaterialAt(material, index) {
        return Array.isArray(material) ? material[index] || material[0] : material;
    }

    function createGeometryBucket(material) {
        return {
            material: makeGhostMaterial(material),
            positions: [],
            normals: [],
            uvs: []
        };
    }

    function appendVertexToBucket(geometry, vertex_index, matrix, normal_matrix, bucket) {
        const position = geometry.attributes.position;
        const normal = geometry.attributes.normal;
        const uv = geometry.attributes.uv;
        const vertex = appendVertexToBucket.vertex || (appendVertexToBucket.vertex = new THREE.Vector3());
        const normal_vertex = appendVertexToBucket.normal || (appendVertexToBucket.normal = new THREE.Vector3());
        vertex.fromBufferAttribute(position, vertex_index).applyMatrix4(matrix);
        bucket.positions.push(vertex.x, vertex.y, vertex.z);
        if (normal) {
            normal_vertex.fromBufferAttribute(normal, vertex_index).applyMatrix3(normal_matrix).normalize();
            bucket.normals.push(normal_vertex.x, normal_vertex.y, normal_vertex.z);
        } else {
            bucket.normals.push(0, 1, 0);
        }
        if (uv) {
            bucket.uvs.push(uv.getX(vertex_index), uv.getY(vertex_index));
        } else {
            bucket.uvs.push(0, 0);
        }
    }

    function appendGeometryGroupToBucket(geometry, group, matrix, normal_matrix, bucket) {
        const index = geometry.index;
        const end = group.start + group.count;
        for (let i = group.start; i < end; i++) {
            appendVertexToBucket(geometry, index ? index.getX(i) : i, matrix, normal_matrix, bucket);
        }
    }

    function trimBatchGhostCache() {
        const limit = Math.max(1, Number(state.settings.batch_cache_limit) || 1);
        while (batch_ghost_cache.size > limit) {
            const key = batch_ghost_cache.keys().next().value;
            const entry = batch_ghost_cache.get(key);
            batch_ghost_cache.delete(key);
            disposeGhostEntry(entry);
        }
    }

    function appendCubeToBatchBuckets(cube, buckets, normal_matrix) {
        const mesh = cube && cube.mesh;
        const geometry = mesh && mesh.geometry;
        if (!mesh || !geometry || !geometry.attributes || !geometry.attributes.position) return;
        updateMeshWorldMatrix(mesh);
        normal_matrix.getNormalMatrix(mesh.matrixWorld);
        getGeometryGroups(geometry).forEach(group => {
            const source_material = getSourceMaterialAt(mesh.material, group.materialIndex || 0);
            const key = getMaterialBucketKey(source_material);
            let bucket = buckets.get(key);
            if (!bucket) {
                bucket = createGeometryBucket(source_material);
                buckets.set(key, bucket);
            }
            appendGeometryGroupToBucket(geometry, group, mesh.matrixWorld, normal_matrix, bucket);
        });
    }

    function createBatchGhostEntryFromBuckets(buckets, name) {
        if (!buckets || !buckets.size || typeof THREE === 'undefined') return null;
        const root = makeNonInteractive(new THREE.Group());
        root.name = name || 'Hidden Ghost Preview Batch';
        root.visible = false;
        root.matrixAutoUpdate = false;
        root.renderOrder = -9;
        root.frustumCulled = false;

        buckets.forEach(bucket => {
            if (!bucket.positions.length) return;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
            if (bucket.normals.length) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3));
            if (bucket.uvs.length) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2));
            if (geometry.computeBoundingSphere) geometry.computeBoundingSphere();
            const mesh = makeNonInteractive(new THREE.Mesh(geometry, bucket.material));
            mesh.name = 'Hidden Ghost Preview Batch Part';
            mesh.matrixAutoUpdate = false;
            mesh.renderOrder = -9;
            mesh.frustumCulled = false;
            mesh.userData.dispose_geometry = true;
            mesh.userData.dispose_material = true;
            root.add(mesh);
            if (state.settings.show_edges) {
                const edge_geometry = new THREE.EdgesGeometry(geometry, 1);
                const edges = makeNonInteractive(new THREE.LineSegments(edge_geometry, ghost_edge_material));
                edges.name = 'Hidden Ghost Preview Batch Edges';
                edges.matrixAutoUpdate = false;
                edges.renderOrder = -11;
                edges.frustumCulled = false;
                edges.visible = true;
                edges.userData.dispose_geometry = true;
                root.add(edges);
            }
        });

        if (!root.children.length) {
            disposeGhostChild(root);
            return null;
        }
        return {mesh: root, edges: null, batch: true};
    }

    function requestBatchFrame(callback) {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(callback, {timeout: 40});
        } else {
            requestAnimationFrame(callback);
        }
    }

    function startBatchGhostBuild(node, cubes, key) {
        cancelBatchBuildTask();
        const task = {
            key,
            node,
            cubes: cubes.slice(),
            index: 0,
            buckets: new Map(),
            normal_matrix: new THREE.Matrix3(),
            cancelled: false
        };
        batch_build_task = task;

        function step() {
            if (task.cancelled || batch_build_task !== task || hover_node !== node) return;
            const get_time = typeof performance !== 'undefined' && performance.now ? () => performance.now() : () => Date.now();
            const start = get_time();
            const budget = Math.max(2, Number(state.settings.batch_build_budget_ms) || 8);
            while (task.index < task.cubes.length) {
                safe(() => appendCubeToBatchBuckets(task.cubes[task.index], task.buckets, task.normal_matrix));
                task.index++;
                const now = get_time();
                if (now - start >= budget) {
                    requestBatchFrame(step);
                    return;
                }
            }

            batch_build_task = null;
            if (task.cancelled || hover_node !== node) return;
            const entry = createBatchGhostEntryFromBuckets(task.buckets, 'Hidden Ghost Preview Batch ' + (node && node.name || 'Group'));
            if (!entry) {
                requestRender();
                return;
            }
            batch_ghost_cache.set(key, entry);
            trimBatchGhostCache();
            hideVisibleGhostEntries();
            showGhostEntry(entry);
            hover_signature = getHoverSignature(node, task.cubes);
            requestRender();
        }

        requestBatchFrame(step);
    }

    function getCachedBatchGhostEntry(node, cubes) {
        const key = getNodeSignature(node, cubes);
        let entry = batch_ghost_cache.get(key);
        if (entry) {
            batch_ghost_cache.delete(key);
            batch_ghost_cache.set(key, entry);
            return entry;
        }
        if (!batch_build_task || batch_build_task.key !== key) startBatchGhostBuild(node, cubes, key);
        return null;
    }

    function makeEdgeForMesh(mesh) {
        if (!state.settings.show_edges || !mesh || !mesh.geometry || typeof THREE === 'undefined') return null;
        const edge_geometry = new THREE.EdgesGeometry(mesh.geometry, 1);
        const edges = makeNonInteractive(new THREE.LineSegments(edge_geometry, ghost_edge_material));
        edges.name = 'Hidden Ghost Preview Edges';
        edges.matrix.copy(mesh.matrix);
        edges.matrixAutoUpdate = false;
        edges.renderOrder = -11;
        edges.frustumCulled = false;
        edges.visible = false;
        edges.userData.dispose_geometry = true;
        return edges;
    }

    function createCubeGhost(cube) {
        const source = cube && cube.mesh;
        if (!source || !source.geometry) return null;
        updateMeshWorldMatrix(source);
        const ghost_material = makeGhostMaterialSource(source.material);
        const mesh = makeNonInteractive(new THREE.Mesh(source.geometry, ghost_material));
        mesh.name = 'Hidden Ghost Preview ' + (cube.name || cube.uuid);
        mesh.matrix.copy(source.matrixWorld);
        mesh.matrixAutoUpdate = false;
        mesh.renderOrder = -9;
        mesh.frustumCulled = false;
        mesh.visible = false;
        mesh.userData.dispose_material = true;
        if (Array.isArray(mesh.material)) {
            mesh.material.forEach(material => {
                if (material) material.wireframe = false;
            });
        } else if (mesh.material) {
            mesh.material.wireframe = false;
        }
        return mesh;
    }

    function createGhostEntry(cube) {
        const mesh = createCubeGhost(cube);
        if (!mesh) return null;
        const edges = makeEdgeForMesh(mesh);
        return {cube, mesh, edges};
    }

    function syncGhostEntryTransform(entry) {
        if (!entry || !entry.cube || !entry.cube.mesh || !entry.mesh) return;
        updateMeshWorldMatrix(entry.cube.mesh);
        entry.mesh.matrix.copy(entry.cube.mesh.matrixWorld);
        entry.mesh.matrixWorldNeedsUpdate = true;
        if (entry.edges) {
            entry.edges.matrix.copy(entry.mesh.matrix);
            entry.edges.matrixWorldNeedsUpdate = true;
        }
    }

    function showGhostEntry(entry) {
        if (!entry || !entry.mesh) return;
        syncGhostEntryTransform(entry);
        if (ghost_group && entry.mesh.parent !== ghost_group) ghost_group.add(entry.mesh);
        if (ghost_group && entry.edges && entry.edges.parent !== ghost_group) ghost_group.add(entry.edges);
        entry.mesh.visible = true;
        if (entry.edges) entry.edges.visible = !!state.settings.show_edges;
        visible_ghost_entries.add(entry);
    }

    function rebuildGhostCache(force) {
        if (!state.enabled || typeof THREE === 'undefined') return;
        const group = ensureGhostGroup();
        if (!group || !ensureEdgeMaterial()) return;
        const cubes = collectCacheableCubes();
        const signature = buildCacheSignature(cubes);
        if (!force && !cache_dirty && signature === cache_signature) return;

        hideVisibleGhostEntries();
        clearGhostCache();
        cache_signature = signature;
        hover_signature = '';
        cache_dirty = false;

        cubes.forEach(cube => safe(() => {
            const entry = createGhostEntry(cube);
            if (entry) ghost_cache.set(cube.uuid, entry);
        }));
        cache_dirty = false;
        if (hover_node) requestRender();
    }

    function markGhostCacheDirty() {
        cache_dirty = true;
        cache_signature = '';
        cache_version++;
        hover_signature = '';
    }

    function scheduleGhostCacheRebuild(delay) {
        markGhostCacheDirty();
        clearTimeout(cache_rebuild_timer);
        cache_rebuild_timer = setTimeout(() => {
            cache_rebuild_timer = null;
            rebuildGhostCache(true);
            if (hover_node) rebuildGhosts(true);
        }, Math.max(0, Number(delay ?? state.settings.cache_rebuild_ms) || 0));
    }

    function getOutlinerNodeFromTarget(target) {
        const html_node = target && target.closest ? target.closest('.outliner_node') : null;
        if (!html_node || !html_node.id) return null;
        if (typeof OutlinerNode !== 'undefined' && OutlinerNode.uuids) return OutlinerNode.uuids[html_node.id] || null;
        return null;
    }

    function isPreviewableNode(node) {
        return !!(
            (typeof Cube !== 'undefined' && node instanceof Cube) ||
            (typeof Group !== 'undefined' && node instanceof Group)
        );
    }

    function setHoverNode(node) {
        node = isPreviewableNode(node) ? node : null;
        if (hover_node === node) return;
        hover_node = node;
        if (hover_node && state.enabled) {
            rebuildGhosts(true);
        } else {
            clearGhosts();
        }
    }

    function isEventStillInsideNode(event) {
        if (!event || !event.relatedTarget) return false;
        const current_node = event.target && event.target.closest ? event.target.closest('.outliner_node') : null;
        const next_node = event.relatedTarget && event.relatedTarget.closest ? event.relatedTarget.closest('.outliner_node') : null;
        return current_node && next_node && current_node === next_node;
    }

    function handleOutlinerMouseOver(event) {
        if (!state.enabled) return;
        setHoverNode(getOutlinerNodeFromTarget(event.target));
    }

    function handleOutlinerMouseOut(event) {
        if (isEventStillInsideNode(event)) return;
        setHoverNode(getOutlinerNodeFromTarget(event.relatedTarget));
    }

    function installOutlinerHoverListeners() {
        const list = typeof document !== 'undefined' ? document.getElementById('cubes_list') : null;
        if (!list || list.dataset.hiddenGhostPreviewHover === '1') return false;
        list.dataset.hiddenGhostPreviewHover = '1';
        list.addEventListener('mouseover', handleOutlinerMouseOver, true);
        list.addEventListener('mouseout', handleOutlinerMouseOut, true);
        dom_event_cleanups.push(() => {
            list.removeEventListener('mouseover', handleOutlinerMouseOver, true);
            list.removeEventListener('mouseout', handleOutlinerMouseOut, true);
            delete list.dataset.hiddenGhostPreviewHover;
        });
        return true;
    }

    function ensureOutlinerHoverListeners() {
        if (installOutlinerHoverListeners()) return;
        setTimeout(installOutlinerHoverListeners, 100);
    }

    function uninstallOutlinerHoverListeners() {
        dom_event_cleanups.forEach(cleanup => safe(cleanup));
        dom_event_cleanups = [];
    }

    function rebuildGhosts(force) {
        if (!state.enabled) {
            clearGhosts();
            return;
        }
        if (typeof THREE === 'undefined') return;
        const group = ensureGhostGroup();
        if (!group || !ensureEdgeMaterial()) return;
        if (cache_dirty) {
            if (ghost_cache.size) {
                if (!cache_rebuild_timer) scheduleGhostCacheRebuild(0);
            } else {
                rebuildGhostCache(false);
            }
            if (cache_dirty) cache_dirty = false;
        }
        const cubes = collectHoverCubes(hover_node);
        const signature = getHoverSignature(hover_node, cubes);
        if (!force && signature === hover_signature) {
            requestRender();
            return;
        }
        hover_signature = signature;

        hideVisibleGhostEntries();

        if (!cubes.length) {
            requestRender();
            return;
        }

        if (cubes.length >= Math.max(2, Number(state.settings.batch_threshold) || 80)) {
            const batch_entry = getCachedBatchGhostEntry(hover_node, cubes);
            if (batch_entry) showGhostEntry(batch_entry);
            requestRender();
            return;
        }

        cubes.forEach(cube => {
            let entry = ghost_cache.get(cube.uuid);
            if (!entry) {
                entry = createGhostEntry(cube);
                if (entry) ghost_cache.set(cube.uuid, entry);
            }
            showGhostEntry(entry);
        });

        requestRender();
    }

    function openSettingsDialog() {
        if (typeof Dialog === 'undefined') return;
        const labels = {
            title: '隐藏内容半透明预览设置',
            opacity: '半透明不透明度',
            edgeColor: '边线颜色',
            showEdges: '显示边线',
            edgeOpacity: '边线不透明度',
            maxCubes: '最大预览 Cube 数',
            batchThreshold: '合批预览阈值',
            batchCacheLimit: '合批缓存组数',
            batchBuildBudget: '每帧合批耗时 ms',
            prebuildCubeLimit: '单 Cube 预建上限',
            onlyHidden: '只预览已隐藏对象',
            depthTest: '遵守深度遮挡'
        };
        new Dialog({
            id: 'hidden_ghost_preview_settings',
            title: labels.title,
            form: {
                opacity: {
                    label: labels.opacity,
                    type: 'number',
                    value: state.settings.opacity,
                    min: 0.02,
                    max: 0.8,
                    step: 0.02
                },
                edge_color: {
                    label: labels.edgeColor,
                    type: 'color',
                    value: '#' + state.settings.edge_color.toString(16).padStart(6, '0')
                },
                show_edges: {
                    label: labels.showEdges,
                    type: 'checkbox',
                    value: state.settings.show_edges
                },
                edge_opacity: {
                    label: labels.edgeOpacity,
                    type: 'number',
                    value: state.settings.edge_opacity,
                    min: 0.02,
                    max: 1,
                    step: 0.02
                },
                max_cubes: {
                    label: labels.maxCubes,
                    type: 'number',
                    value: state.settings.max_cubes,
                    min: 0,
                    max: 100000,
                    step: 100
                },
                batch_threshold: {
                    label: labels.batchThreshold,
                    type: 'number',
                    value: state.settings.batch_threshold,
                    min: 2,
                    max: 10000,
                    step: 10
                },
                batch_cache_limit: {
                    label: labels.batchCacheLimit,
                    type: 'number',
                    value: state.settings.batch_cache_limit,
                    min: 1,
                    max: 64,
                    step: 1
                },
                batch_build_budget_ms: {
                    label: labels.batchBuildBudget,
                    type: 'number',
                    value: state.settings.batch_build_budget_ms,
                    min: 2,
                    max: 32,
                    step: 1
                },
                prebuild_cube_limit: {
                    label: labels.prebuildCubeLimit,
                    type: 'number',
                    value: state.settings.prebuild_cube_limit,
                    min: 0,
                    max: 10000,
                    step: 50
                },
                only_hidden: {
                    label: labels.onlyHidden,
                    type: 'checkbox',
                    value: state.settings.only_hidden
                },
                depth_test: {
                    label: labels.depthTest,
                    type: 'checkbox',
                    value: state.settings.depth_test
                }
            },
            onConfirm(form) {
                state.settings.opacity = clamp(Number(form.opacity) || 0.34, 0.02, 0.8);
                state.settings.edge_color = parseInt(String(form.edge_color || '#66ccff').replace('#', ''), 16) || 0x66ccff;
                state.settings.show_edges = !!form.show_edges;
                state.settings.edge_opacity = clamp(Number(form.edge_opacity) || 0.12, 0.02, 1);
                state.settings.max_cubes = Math.max(0, Number(form.max_cubes) || 0);
                state.settings.batch_threshold = Math.max(2, Number(form.batch_threshold) || 80);
                state.settings.batch_cache_limit = Math.max(1, Number(form.batch_cache_limit) || 8);
                state.settings.batch_build_budget_ms = clamp(Number(form.batch_build_budget_ms) || 8, 2, 32);
                state.settings.prebuild_cube_limit = Math.max(0, Number(form.prebuild_cube_limit) || 0);
                state.settings.only_hidden = !!form.only_hidden;
                state.settings.depth_test = !!form.depth_test;
                scheduleGhostCacheRebuild(0);
            }
        }).show();
    }

    function registerUI() {
        const toggle = new Toggle('hidden_ghost_preview_toggle', {
            name: '隐藏内容半透明预览',
            description: '鼠标悬停在 Outliner 的隐藏 Cube 或 Group 上时，用原材质半透明显示内容',
            icon: 'visibility',
            category: 'view',
            default: state.enabled,
            onChange(value) {
                state.enabled = !!value;
                if (state.enabled) {
                    ensureOutlinerHoverListeners();
                    scheduleGhostCacheRebuild(0);
                    if (hover_node) rebuildGhosts(true);
                    quick('隐藏内容半透明预览：开启');
                } else {
                    setHoverNode(null);
                    clearGhostCache();
                    quick('隐藏内容半透明预览：关闭');
                }
            }
        });
        actions.push(toggle);

        const refresh = new Action('hidden_ghost_preview_refresh', {
            name: '刷新隐藏内容预览缓存',
            description: '重新预建隐藏对象的半透明预览缓存',
            icon: 'refresh',
            category: 'view',
            click: () => scheduleGhostCacheRebuild(0)
        });
        actions.push(refresh);

        const settings = new Action('hidden_ghost_preview_settings_action', {
            name: '隐藏内容预览设置',
            icon: 'settings',
            category: 'view',
            click: openSettingsDialog
        });
        actions.push(settings);

        if (typeof MenuBar !== 'undefined' && MenuBar.addAction) {
            safe(() => MenuBar.addAction(toggle, 'view'));
            safe(() => MenuBar.addAction(refresh, 'view'));
            safe(() => MenuBar.addAction(settings, 'view'));
        }
    }

    function unregisterUI() {
        actions.forEach(action => safe(() => action.delete && action.delete()));
        actions = [];
    }

    function registerEvents() {
        addListener('update_view', scheduleFrameRefresh);
        addListener('finished_edit', () => scheduleGhostCacheRebuild(0));
        addListener('undo', () => {
            setHoverNode(null);
            scheduleGhostCacheRebuild(0);
        });
        addListener('redo', () => {
            setHoverNode(null);
            scheduleGhostCacheRebuild(0);
        });
        addListener('select_project', () => {
            setHoverNode(null);
            ensureOutlinerHoverListeners();
            scheduleGhostCacheRebuild(0);
        });
        addListener('unselect_project', () => {
            setHoverNode(null);
            clearGhostCache();
        });
        addListener('close_project', () => {
            setHoverNode(null);
            clearGhostCache();
        });
        addListener('change_texture', () => scheduleGhostCacheRebuild(0));
        addListener('update_texture', () => scheduleGhostCacheRebuild(0));
        addListener('change_view_mode', () => scheduleGhostCacheRebuild(0));
        addListener('update_selection', () => {
            ensureOutlinerHoverListeners();
            scheduleGhostCacheRebuild(state.settings.cache_rebuild_ms);
        });
        addListener('select_mode', () => {
            ensureOutlinerHoverListeners();
            scheduleGhostCacheRebuild(state.settings.cache_rebuild_ms);
        });
    }

    Plugin.register(PLUGIN_ID, {
        title: 'Hidden Ghost Preview',
        author: 'AI Assistant',
        description: '鼠标悬停在 Outliner 的隐藏 Cube 或 Group 上时，用原材质半透明渲染隐藏内容。',
        icon: 'visibility',
        version: VERSION,
        variant: 'both',
        min_version: '4.0.0',
        onload() {
            registerUI();
            registerEvents();
            ensureOutlinerHoverListeners();
            scheduleGhostCacheRebuild(0);
            quick('Hidden Ghost Preview v' + VERSION + ' 已加载');
        },
        onunload() {
            removeListeners();
            uninstallOutlinerHoverListeners();
            unregisterUI();
            disposeAll();
            quick('Hidden Ghost Preview 已卸载');
        }
    });

})();
