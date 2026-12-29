// Standalone Blockbench plugin. No renderer or MCMO dependency.
(function() {
    'use strict';

    const id = 'model_load_optimizer';
    const minimum = 128;
    const releases = [];
    let installed = false, loading = false, last = null, parsing, switching, lastSwitch = null;
    const api = {getStats: () => last && {...last}, getSessionStats: () => lastSwitch && {...lastSwitch}};

    const sources = new WeakMap();
    function source(fn) {
        if (typeof fn !== 'function') return '';
        if (!sources.has(fn)) sources.set(fn, Function.prototype.toString.call(fn).replace(/\s+/g, ''));
        return sources.get(fn);
    }

    // Always restore the original descriptor, including inherited methods on
    // Vue arrays. Never overwrite a replacement installed by somebody else.
    function patch(target, key, value, cleanup) {
        const own = Object.getOwnPropertyDescriptor(target, key);
        if (own?.get && own.set) {
            // Codecs are Vue-observed in desktop builds. Preserve the getter,
            // setter and dependency tracking instead of redefining the field.
            const original = target[key];
            target[key] = value;
            if (target[key] !== value) return false;
            cleanup.push(() => { if (target[key] === value) target[key] = original; });
            return true;
        }
        if (own ? !own.writable : !Object.isExtensible(target)) return false;
        Object.defineProperty(target, key, own ? {...own, value} :
            {value, configurable: true, writable: true});
        cleanup.push(() => {
            if (target[key] !== value) return;
            if (own) Object.defineProperty(target, key, own);
            else delete target[key];
        });
        return true;
    }

    function restore(cleanup) {
        while (cleanup.length) cleanup.pop()();
    }

    function usable(list) {
        return Array.isArray(list) && !list.length && Object.isExtensible(list) &&
            list.includes === Array.prototype.includes && list.indexOf === Array.prototype.indexOf &&
            !list.__ob__?.dep?.subs?.some(w => w?.sync);
    }

    function countInput(format, model) {
        if (format === 'bedrock') {
            const geometries = model?.['minecraft:geometry'];
            if (geometries?.length !== 1 || !Array.isArray(geometries[0]?.bones)) return 0;
            let count = 0;
            for (const bone of geometries[0].bones) count += bone?.cubes?.length || 0;
            return count;
        }
        return Array.isArray(model?.elements) ? model.elements.length : 0;
    }

    function stockRegistration() {
        return source(Cube.prototype.init).includes('super.init()') &&
            source(OutlinerElement.prototype.init).includes('Project.elements.safePush(this)') &&
            source(OutlinerNode.prototype.init).includes('Outliner.root.indexOf(this)') &&
            source(OutlinerNode.prototype.init).includes('.uuids[this.uuid]=this') &&
            source(OutlinerNode.prototype.addTo).includes('.includes(this)') &&
            source(Array.prototype.safePush).includes('this.includes(') &&
            source(Array.prototype.indexOf).includes('[nativecode]') &&
            source(Array.prototype.includes).includes('[nativecode]');
    }

    // The stock project codec constructs a fresh Cube, calls init(), maps
    // texture IDs and calls init() again. Keep both calls and the original
    // push, controller setup, events and Vue notifications. Only answer the
    // membership questions for this exact node during registration.
    function accelerateRegistration(session, cleanup) {
        const {project, root, elements, stats} = session;
        const init = Cube.prototype.init;
        const {indexOf, includes} = Array.prototype;
        let active, previous, template;
        // Only the codec's own fresh nodes can safely skip a negative lookup.
        // A plugin may have pre-inserted arbitrary nodes in a load listener.
        if (session.format === 'project') {
            const fromSave = OutlinerElement.fromSave;
            if (!source(fromSave).includes(').init()') ||
                !patch(OutlinerElement, 'fromSave', function(data, keep) {
                    if (!session.live) return fromSave.apply(this, arguments);
                    const outer = template;
                    template = keep && (!data?.type || data.type === 'cube') ? data : null;
                    try {
                        return fromSave.apply(this, arguments);
                    } finally {
                        template = outer;
                    }
                }, cleanup)) return;
        }
        function fresh(item) {
            if (session.format === 'project') return template?.uuid === item.uuid;
            if (session.format === 'java_block') return root[root.length - 1] === item;
            return item.parent instanceof Group && item.parent.children.at(-1) === item;
        }
        function current(item) {
            return active === item && item && installed && session.live && Project === project &&
                Outliner.root === root && project.elements === elements &&
                OutlinerNode.uuids[item.uuid] === item;
        }
        function register() {
            if (!session.live || !installed) return init.apply(this, arguments);
            const outer = active;
            active = null;
            if (Project === project && Object.getPrototypeOf(this) === Cube.prototype &&
                this.uuid && !session.treeStarted && !project.EditSession &&
                (this === previous || (fresh(this) && !Object.hasOwn(OutlinerNode.uuids, this.uuid) && !this.mesh))) {
                active = this;
            }
            try {
                return init.apply(this, arguments);
            } finally {
                previous = this;
                active = outer;
            }
        }
        function rootIndex(item) {
            if (this === root && arguments.length === 1 && current(item)) {
                // Java block pushes the new node before starting init().
                if (root[root.length - 1] === item) return root.length - 1;
                if (session.format === 'project' && item !== previous && !item.mesh) return -1;
            }
            return indexOf.apply(this, arguments);
        }
        function rootIncludes(item) {
            if (this === root && arguments.length === 1 && current(item)) return rootIndex.call(root, item) >= 0;
            return includes.apply(this, arguments);
        }
        function registered(item) {
            if (this === elements && arguments.length === 1 && current(item)) {
                active = null; // No shortcut inside preview setup or any listener.
                if (elements[elements.length - 1] === item) return true;
                if (item !== previous && !item.mesh) {
                    stats.indexed++;
                    return false;
                }
            }
            return includes.apply(this, arguments);
        }
        patch(Cube.prototype, 'init', register, cleanup);
        patch(root, 'indexOf', rootIndex, cleanup);
        patch(root, 'includes', rootIncludes, cleanup);
        patch(elements, 'includes', registered, cleanup);
    }

    // All nodes must still be direct children of the one temporary root.
    // Only batch a complete one-to-one tree. Legacy 4.x groups are created
    // inline by parseGroups, while 5.x groups already have UUID entries.
    function validateTree(session, tree, legacy) {
        const {root, elements, project} = session;
        const groups = Group.all;
        if (!Array.isArray(tree) || !tree.length || root !== Outliner.root || project !== Project ||
            elements !== project.elements || root.length !== elements.length + groups.length ||
            (legacy && groups.length) || root.__ob__?.dep?.subs?.some(w => w?.sync)) return;
        const ids = new Map(), groupIds = new Set();
        for (const node of root) {
            if (!node || typeof node.uuid !== 'string' || !node.uuid || node.parent !== 'root' || ids.has(node.uuid) ||
                OutlinerNode.uuids[node.uuid] !== node || node.removeFromParent !== OutlinerNode.prototype.removeFromParent ||
                node.getParentArray !== OutlinerNode.prototype.getParentArray ||
                (node instanceof Group ? node.children.length : !(node instanceof Cube ||
                    (typeof Locator === 'function' && node instanceof Locator)))) return;
            ids.set(node.uuid, node);
        }
        const pending = [tree];
        while (pending.length) {
            const children = pending.pop();
            for (const item of children) {
                if (typeof item === 'string' || (legacy && Number.isSafeInteger(item) && item >= 0)) {
                    const uuid = typeof item === 'string' ? item : elements[item]?.uuid;
                    if (!ids.has(uuid) || ids.get(uuid) instanceof Group) return;
                    ids.delete(uuid);
                } else {
                    if (typeof item?.uuid !== 'string' || !item.uuid || item.selected ||
                        !Array.isArray(item.children) || item.content) return;
                    if (legacy) {
                        if (groupIds.has(item.uuid) || OutlinerNode.uuids[item.uuid]) return;
                        groupIds.add(item.uuid);
                    } else {
                        if (item.name !== undefined || !(ids.get(item.uuid) instanceof Group)) return;
                        ids.delete(item.uuid);
                    }
                    pending.push(item.children);
                }
            }
        }
        return ids.size === 0;
    }

    function accelerateOutliner(session, cleanup) {
        const legacy = typeof Outliner.loadJSON !== 'function';
        const owner = legacy ? window : Outliner;
        const key = legacy ? 'parseGroups' : 'loadJSON';
        const load = owner[key], code = source(load);
        const {root, stats} = session;
        if (!code.includes('.removeFromParent()') || !code.includes('.root,') ||
            !code.includes('.uuids[') || !code.includes('Group.all.forEach(') ||
            !source(OutlinerNode.prototype.removeFromParent).includes('.remove(this)') ||
            root.remove !== Array.prototype.remove || !source(root.remove).includes('this.splice(')) return;
        function tree(array, add) {
            if (!installed || !session.live || session.treeStarted || add || arguments.length !== 1 ||
                array !== session.model.outliner || !validateTree(session, array, legacy)) {
                return load.apply(this, arguments);
            }
            session.treeStarted = true;
            const temporary = [], original = root.remove;
            const waiting = new Set(root);
            try {
                // Native loadJSON detaches all groups first, then each element
                // exactly once. A single Vue splice avoids shifting O(n²)
                // entries while the stock loader builds the ordered tree.
                if (!patch(root, 'remove', function(node) {
                    if (this === root && arguments.length === 1 && waiting.delete(node)) return;
                    return original.apply(this, arguments);
                }, temporary)) return load.apply(this, arguments);
                root.splice(0, root.length);
                stats.batchedRoot = true;
                return load.apply(this, arguments);
            } finally {
                restore(temporary);
                // A failed group setup (especially in 4.x) must leave all
                // unvisited nodes at the front, just like native removal.
                if (waiting.size && stats.batchedRoot) {
                    const present = new Set(root);
                    const pending = Array.from(waiting).filter(node => node.parent === 'root' && !present.has(node));
                    for (let end = pending.length; end > 0; end -= 4096) {
                        root.unshift(...pending.slice(Math.max(0, end - 4096), end));
                    }
                }
                waiting.clear();
            }
        }
        patch(owner, key, tree, cleanup);
    }

    const outlineOrder = [2, 3, 6, 7, 2, 0, 1, 4, 5, 0, 5, 7, 6, 4, 1, 3];

    // Compare the entire controller method. @names match the local names
    // chosen by the bundler. An extended or replaced controller stays native.
    function matchesGeometryMethod(code, template) {
        const names = [];
        const pattern = template.replace(/[\s;]/g, '').split(/(@[a-zA-Z]+)/).map(part => {
            if (!part.startsWith('@')) return part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
            const seen = names.indexOf(part);
            if (seen !== -1) return '\\' + (seen + 1);
            names.push(part);
            return '([\\w$]+)';
        }).join('');
        return new RegExp('^' + pattern + '$').test(code);
    }

    function stockGeometryMethod(fn) {
        if (typeof fn !== 'function') return;
        const code = Function.prototype.toString.call(fn)
            .replace(/\/\/[^\r\n]*|[\s;]/g, '').replace(/'/g, '"');
        const points = '[' + outlineOrder.map(i => '@corners[' + i + ']').join(',') + ']';
        const notify = 'this.dispatchEvent("update_geometry",{@cube})';
        const ready = 'let @mesh=@cube.mesh;var @from=@cube.from.slice()';
        const geometry = '@mesh.geometry';
        const vertices = geometry + '.attributes.position.array.slice(@i*3,@i*3+3)';
        const tail = '@mesh.outline.geometry.setFromPoints(@points)';
        const plain = ready + 'var @to=@cube.to.slice()' +
            'adjustFromAndToForInflateAndStretch(@from,@to,@cube)' +
            '@from.forEach((@v,@f)=>{@from[@f]-=@cube.origin[@f]})' +
            '@to.forEach((@w,@t)=>{@to[@t]-=@cube.origin[@t];if(@from[@t]===@to[@t]){@to[@t]+=0.001}})' +
            geometry + '.setShape(@from,@to)' + geometry + '.computeBoundingBox()' +
            geometry + '.computeBoundingSphere()' +
            'var @corners=[0,1,2,3,4,5,6,7].map(@i=>{return ' + vertices + '})' +
            'let @points=' + points + '.map(@point=>new THREE.Vector3().fromArray(@point))' + tail;
        if (matchesGeometryMethod(code, 'updateGeometry(@cube){' + plain +
            'this.updatePixelGrid(@cube)' + notify + '}')) return 'stock';
        if (matchesGeometryMethod(code, 'updateGeometry(@cube){if(@cube.resizable){' + plain +
            '}this.updatePixelGrid(@cube)' + notify + '}')) return 'legacy';
        const bundled = ready + ',@to=@cube.to.slice();@adjust(@from,@to,@cube),' +
            '@from.forEach((@v,@f)=>{@from[@f]-=@cube.origin[@f]}),' +
            '@to.forEach((@w,@t)=>{@to[@t]-=@cube.origin[@t],@from[@t]===@to[@t]&&(@to[@t]+=.001)}),' +
            geometry + '.setShape(@from,@to),' + geometry + '.computeBoundingBox(),' +
            geometry + '.computeBoundingSphere();' +
            'var @corners=[0,1,2,3,4,5,6,7].map(@i=>' + vertices + ');' +
            'let @points=' + points + '.map(@point=>new THREE.Vector3().fromArray(@point));' + tail;
        if (matchesGeometryMethod(code, 'updateGeometry(@cube){' + bundled +
            ',this.updatePixelGrid(@cube),this.dispatchEvent("update_geometry",{element:@cube})}')) return 'stock';
    }

    // Only the layout of a unit box is shared. Every Mesh gets its own
    // BufferGeometry ID, typed arrays, groups and bounds for native editing.
    let unitBox;
    function freshBox() {
        const template = unitBox ??= new THREE.BoxGeometry(1, 1, 1);
        const box = Reflect.construct(THREE.BufferGeometry, [], THREE.BoxGeometry);
        box.type = template.type;
        box.parameters = {...template.parameters};
        box.setIndex(new THREE.Uint16BufferAttribute(template.index.array, 1));
        for (const name of ['position', 'normal', 'uv']) {
            const attr = template.attributes[name];
            box.setAttribute(name, new THREE.Float32BufferAttribute(attr.array, attr.itemSize));
        }
        for (const group of template.groups) box.addGroup(group.start, group.count, group.materialIndex);
        return box;
    }

    function setupMode(method) {
        const code = Function.prototype.toString.call(method)
            .replace(/\/\/[^\r\n]*|[\s;]/g, '').replace(/'/g, '"');
        const head = 'setup(@cube){let @mesh=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),Canvas.emptyMaterials[0])';
        const mesh = ['Project.nodes_3d[@cube.uuid]=@mesh', '@mesh.name=@cube.uuid', '@mesh.type="cube"',
            '@mesh.isElement=true', '@mesh.visible=@cube.visibility', '@mesh.rotation.order=Format.euler_order',
            '@mesh.geometry.setAttribute("highlight",new THREE.BufferAttribute(new Uint8Array(24).fill(0),1))'];
        const line = ['@line.no_export=true', '@line.name=@cube.uuid+"_outline"', '@line.visible=@cube.selected',
            '@line.renderOrder=2', '@line.frustumCulled=false', '@mesh.outline=@line', '@mesh.add(@line)',
            'this.updateTransform(@cube)', 'this.updateGeometry(@cube)', 'this.updateFaces(@cube)',
            'this.updateUV(@cube)', 'this.updateRenderOrder(@cube)', 'this.dispatchEvent("setup",{@cube})'];
        const construct = '@line=new THREE.Line(@geometry,Canvas.outlineMaterial)';
        const plain = head + mesh.join('') + 'let @geometry=new THREE.BufferGeometry()let ' + construct + line.join('') + '}';
        if (matchesGeometryMethod(code, plain.replace('Format.euler_order', '"ZYX"'))) return 'legacy';
        const minified = head + mesh.join(',') + 'let @geometry=new THREE.BufferGeometry,' + construct + line.join(',') + '}';
        if (matchesGeometryMethod(code, plain) || matchesGeometryMethod(code, minified
            .replace(/=true/g, '=!0').replace('=false', '=!1').replace('{@cube}', '{element:@cube}'))) return 'stock';
    }

    const setupMethods = new WeakMap();
    function accelerateSetup(session, cleanup, controller) {
        const original = controller.setup;
        if (typeof original !== 'function' || String(THREE.REVISION) !== '129' ||
            Object.getPrototypeOf(THREE.BoxGeometry) !== THREE.BufferGeometry ||
            !source(THREE.BoxGeometry).includes('widthSegments') || !THREE.Uint16BufferAttribute) return;
        if (!setupMethods.has(original)) setupMethods.set(original, setupMode(original));
        const mode = setupMethods.get(original);
        if (!mode) return;
        function setup(element) {
            if (!installed || !session.live || Project !== session.project || Project.EditSession ||
                this !== controller || Cube.preview_controller !== controller || arguments.length !== 1 ||
                !element || Object.getPrototypeOf(element) !== Cube.prototype || element.mesh ||
                element.preview_controller !== controller) return original.apply(this, arguments);
            const mesh = new THREE.Mesh(freshBox(), Canvas.emptyMaterials[0]);
            Project.nodes_3d[element.uuid] = mesh;
            mesh.name = element.uuid;
            mesh.type = 'cube';
            mesh.isElement = true;
            mesh.visible = element.visibility;
            mesh.rotation.order = mode === 'legacy' ? 'ZYX' : Format.euler_order;
            mesh.geometry.setAttribute('highlight', new THREE.BufferAttribute(new Uint8Array(24), 1));
            const line = new THREE.Line(new THREE.BufferGeometry(), Canvas.outlineMaterial);
            line.no_export = true;
            line.name = element.uuid + '_outline';
            line.visible = element.selected;
            line.renderOrder = 2;
            line.frustumCulled = false;
            mesh.outline = line;
            mesh.add(line);
            this.updateTransform(element);
            this.updateGeometry(element);
            this.updateFaces(element);
            this.updateUV(element);
            this.updateRenderOrder(element);
            this.dispatchEvent('setup', {element});
            session.stats.boxCopies++;
        }
        patch(controller, 'setup', setup, cleanup);
    }

    const geometryMethods = new WeakMap();
    function accelerateGeometry(session, cleanup) {
        const controller = Cube.preview_controller;
        const update = controller?.updateGeometry;
        if (typeof update !== 'function') return;
        if (!geometryMethods.has(update)) geometryMethods.set(update, stockGeometryMethod(update));
        const mode = geometryMethods.get(update);
        if (!mode) return;
        const base = THREE.BufferGeometry.prototype;
        const {setShape, setFromPoints} = base;
        const size = Cube.prototype.size;
        const shapeCode = source(setShape);
        const pointsCode = source(setFromPoints);
        const adjust = window.adjustFromAndToForInflateAndStretch;
        if (!shapeCode.startsWith('function(') || !shapeCode.includes('.array.set([') ||
            !pointsCode.startsWith('setFromPoints(') || !pointsCode.includes('.z||0') ||
            !pointsCode.includes('.setAttribute(') ||
            (mode === 'legacy' && !source(adjust).includes('varhalfSize=element.size().slice()'))) return;
        const from = [0, 0, 0], to = [0, 0, 0];
        // The stock BoxGeometry has all eight corners in its first two
        // faces. The same opposite corners also bound the 16 repeated
        // vertices, so the two box scans plus sphere scan are redundant.
        const stockBounds = source(base.computeBoundingBox).includes('.setFromBufferAttribute(') &&
            source(base.computeBoundingSphere).includes('.distanceToSquared(') &&
            shapeCode.includes('.needsUpdate=') && (shapeCode.match(/\.array\.set\(\[/g) || []).length === 6;
        function updateBounds(geometry, p) {
            if (!stockBounds || geometry.morphAttributes.position ||
                geometry.computeBoundingBox !== base.computeBoundingBox ||
                geometry.computeBoundingSphere !== base.computeBoundingSphere ||
                !Number.isFinite(p[0] + p[1] + p[2] + p[12] + p[7] + p[5])) {
                geometry.computeBoundingBox();
                geometry.computeBoundingSphere();
                return;
            }
            const box = geometry.boundingBox ??= new THREE.Box3();
            const sphere = geometry.boundingSphere ??= new THREE.Sphere();
            box.min.set(Math.min(p[0], p[12]), Math.min(p[1], p[7]), Math.min(p[2], p[5]));
            box.max.set(Math.max(p[0], p[12]), Math.max(p[1], p[7]), Math.max(p[2], p[5]));
            const center = box.getCenter(sphere.center);
            const dx = Math.max(box.max.x - center.x, center.x - box.min.x);
            const dy = Math.max(box.max.y - center.y, center.y - box.min.y);
            const dz = Math.max(box.max.z - center.z, center.z - box.min.z);
            sphere.radius = Math.sqrt(dx * dx + dy * dy + dz * dz);
            session.stats.boxBounds++;
        }
        const vector = value => Array.isArray(value) && value.length === 3;
        let busy = false;
        function updateGeometry(element) {
            if (busy || !installed || !session.live || Project !== session.project || Project.EditSession ||
                this !== controller || Cube.preview_controller !== controller || arguments.length !== 1 ||
                !element || Object.getPrototypeOf(element) !== Cube.prototype || element.preview_controller !== controller ||
                element.size !== size || (mode === 'legacy' &&
                    (!element.resizable || window.adjustFromAndToForInflateAndStretch !== adjust)) ||
                !vector(element.from) || !vector(element.to) || !vector(element.origin) || !vector(element.stretch)) {
                return update.apply(this, arguments);
            }
            const mesh = element.mesh, geometry = mesh?.geometry, outline = mesh?.outline?.geometry;
            const position = geometry?.attributes?.position;
            if (geometry?.constructor !== THREE.BoxGeometry || outline?.constructor !== THREE.BufferGeometry ||
                mesh.outline.parent !== mesh || geometry.setShape !== setShape || outline.setFromPoints !== setFromPoints ||
                position?.itemSize !== 3 || position.count !== 24 || position.isInterleavedBufferAttribute ||
                !(position.array instanceof Float32Array)) return update.apply(this, arguments);
            busy = true;
            try {
                const lengths = element.size();
                for (let axis = 0; axis < 3; axis++) {
                    const half = lengths[axis] / 2;
                    const center = element.from[axis] + half;
                    const extent = (half + element.inflate) * element.stretch[axis];
                    from[axis] = center - extent - element.origin[axis];
                    to[axis] = center + extent - element.origin[axis];
                    if (from[axis] === to[axis]) to[axis] += 0.001;
                }
                geometry.setShape(from, to);
                const positions = geometry.attributes.position.array;
                updateBounds(geometry, positions);
                // Match r129 setFromPoints, including replacement identity
                // and its z || 0 conversion, without intermediate vectors.
                const edge = new THREE.Float32BufferAttribute(outlineOrder.length * 3, 3);
                for (let i = 0; i < outlineOrder.length; i++) {
                    const at = outlineOrder[i] * 3;
                    edge.array[i * 3] = positions[at];
                    edge.array[i * 3 + 1] = positions[at + 1];
                    edge.array[i * 3 + 2] = positions[at + 2] || 0;
                }
                outline.setAttribute('position', edge);
                this.updatePixelGrid(element);
                this.dispatchEvent('update_geometry', {element});
                session.stats.geometryUpdates++;
            } finally {
                busy = false;
            }
        }
        patch(controller, 'updateGeometry', updateGeometry, cleanup);
        accelerateSetup(session, cleanup, controller);
    }

    // setupProject and project.parse both select the same format before
    // creating any elements. Reuse the just-built stock grid only across
    // those two calls. A format or grid setting change forces a real rebuild.
    let opening;
    function installProjectSetup(codec) {
        const load = codec.load;
        if (!source(load).includes('setupProject(') || !source(load).includes('this.parse(')) return;
        function open(model) {
            const build = Canvas.buildGrid;
            if (!installed || loading || opening || this !== codec || !model?.meta || model.skin_model ||
                countInput('project', model) < minimum || typeof three_grid === 'undefined' ||
                typeof CustomTheme === 'undefined' || typeof canvasGridSize !== 'function' ||
                !source(build).includes('side_grid_x') || !source(build).includes('side_grid_z')) {
                return load.apply(this, arguments);
            }
            const cleanup = [], state = opening = {model, reused: 0};
            const uv = deferOpeningUV(model);
            let first;
            function grid() {
                if (!installed || state !== opening || this !== Canvas || arguments.length || !Project ||
                    Project.EditSession || Project.elements.length || !settings.grids.value ||
                    Modes.display || settings.large_box.value || Format !== Formats[model.meta.model_format]) {
                    first = null;
                    return build.apply(this, arguments);
                }
                const colors = Canvas.gizmo_colors;
                const key = [Format.centered_grid, Format.block_size, settings.full_grid.value,
                    settings.base_grid.value, settings.large_grid.value, settings.large_grid_size.value,
                    canvasGridSize(), CustomTheme.data.colors.grid, colors?.r?.getHex?.(), colors?.b?.getHex?.()];
                if (loading && first?.project === Project && first.format === Format &&
                    first.sides === Canvas.side_grids && first.sides?.x?.parent === three_grid &&
                    first.sides.z?.parent === three_grid && three_grid.parent === Canvas.scene &&
                    first.children.length === three_grid.children.length &&
                    first.children.every((child, i) => child === three_grid.children[i]) &&
                    key.every((v, i) => first.key[i] === v)) {
                    first = null;
                    state.reused++;
                    Canvas.scene.add(three_grid);
                    return;
                }
                const result = build.apply(this, arguments);
                first = loading ? null : {key, project: Project, format: Format,
                    sides: Canvas.side_grids, children: three_grid.children.slice()};
                return result;
            }
            try {
                patch(Canvas, 'buildGrid', grid, cleanup);
                const result = load.apply(this, arguments);
                uv?.loaded(Project, state.stats);
                return result;
            } catch (error) {
                uv?.release();
                throw error;
            } finally {
                opening = null;
                restore(cleanup);
            }
        }
        patch(codec, 'load', open, releases);
    }

    const pendingUV = new Set();
    function deferOpeningUV(model, display) {
        const vm = typeof UVEditor === 'object' && UVEditor.vue, watcher = vm?._watcher;
        if (countInput('project', model) < 1024 || (display ?? vm?.display_uv) !== 'all_elements' ||
            !String(Vue.version).startsWith('2.') || !watcher || watcher.vm !== vm || watcher.lazy || watcher.sync ||
            typeof watcher.update !== 'function' || typeof watcher.run !== 'function' ||
            !vm.$el?.isConnected || !source(watcher.update).includes('this.lazy') ||
            vm.$options.beforeUpdate?.length || vm.$options.updated?.length) return;
        for (const pending of pendingUV) pending.release();
        const cleanup = [], update = watcher.update, run = watcher.run;
        const panel = vm.$el, badge = document.createElement('div');
        badge.textContent = 'UV…';
        badge.setAttribute('role', 'status');
        Object.assign(badge.style, {position: 'fixed', zIndex: '1000', padding: '5px 9px',
            background: 'var(--color-back)', color: 'var(--color-text)', pointerEvents: 'none'});
        const rect = panel.getBoundingClientRect();
        badge.style.left = rect.left + 6 + 'px';
        badge.style.top = rect.top + 6 + 'px';
        const inert = panel.inert;
        panel.inert = true;
        document.body.append(badge);
        let dirty = false, active = true, project, listener, raf, timer, deadline;
        const state = {
            release() {
                if (!active) return;
                active = false;
                restore(cleanup);
                listener?.delete();
                cancelAnimationFrame(raf);
                clearTimeout(timer);
                clearTimeout(deadline);
                pendingUV.delete(state);
                if (dirty && watcher.active && !vm._isDestroyed) update.call(watcher);
                panel.inert = inert;
                Vue.nextTick(() => {
                    badge.remove();
                    if (state.stats) state.stats.uvReady = true;
                });
            },
            loaded(value, stats) {
                project = value;
                state.stats = stats;
                if (state.stats) state.stats.uvDeferred = true;
            }
        };
        if (!patch(watcher, 'update', function() {
            if (this !== watcher || !active) return update.apply(this, arguments);
            dirty = true;
        }, cleanup) || !patch(watcher, 'run', function() {
            if (this !== watcher || !active) return run.apply(this, arguments);
            dirty = true;
        }, cleanup)) {
            state.release();
            return;
        }
        pendingUV.add(state);
        listener = Blockbench.on('render_frame', () => {
            if (!project || Project !== project) return state.release();
            if (!Preview.selected?.canvas?.isConnected || raf) return;
            raf = requestAnimationFrame(() => { timer = setTimeout(state.release, 0); });
        });
        deadline = setTimeout(state.release, 1500);
        return state;
    }

    // Keep native face/UV updates and notifications. A dimension refresh often
    // writes the same cube index again, so reuse that small GPU buffer only
    // while the stock controller is refreshing this newly loaded texture.
    const openingTextures = new WeakMap();
    function installTextureRefresh() {
        const load = Texture.prototype.load, faces = Canvas.updateAllFaces;
        if (!source(load).includes('this.img.src=this.source') ||
            !source(faces).includes('.preview_controller.updateFaces(')) return;
        patch(Texture.prototype, 'load', function() {
            openingTextures.delete(this);
            if (installed && parsing?.live && Project === parsing.project) {
                openingTextures.set(this, {project: Project, stats: parsing.stats});
            }
            return load.apply(this, arguments);
        }, releases);
        patch(Canvas, 'updateAllFaces', function(texture) {
            const entry = texture && openingTextures.get(texture);
            if (!installed || this !== Canvas || arguments.length !== 1 ||
                !entry || Project !== entry.project || Project.EditSession) return faces.apply(this, arguments);
            openingTextures.delete(texture);
            const cleanup = [], controller = Cube.preview_controller;
            const update = controller.updateFaces, base = THREE.BufferGeometry.prototype, index = base.setIndex;
            let active;
            if (!source(update).includes('.setIndex(') || !source(index).includes('Array.isArray(')) {
                return faces.apply(this, arguments);
            }
            const start = performance.now();
            try {
                if (!patch(controller, 'updateFaces', function(element) {
                    const previous = active;
                    active = this === controller && element?.constructor === Cube &&
                        element.preview_controller === controller ? element.mesh?.geometry : null;
                    try { return update.apply(this, arguments); }
                    finally { active = previous; }
                }, cleanup) || !patch(base, 'setIndex', function(values) {
                    const current = this.index;
                    if (this === active && arguments.length === 1 && Array.isArray(values) &&
                        current?.constructor === THREE.Uint16BufferAttribute && current.itemSize === 1 &&
                        !current.normalized && current.array instanceof Uint16Array && current.array.length === values.length &&
                        values.every((value, i) => value === current.array[i])) {
                        entry.stats.reusedTextureIndices = (entry.stats.reusedTextureIndices || 0) + 1;
                        return this;
                    }
                    return index.apply(this, arguments);
                }, cleanup)) {
                    restore(cleanup);
                }
                return faces.apply(this, arguments);
            } finally {
                restore(cleanup);
                entry.stats.textureRefreshMs = Math.round((performance.now() - start) * 10) / 10;
            }
        }, releases);
    }

    function installSessionSwitch() {
        const proto = typeof ModelProject === 'function' && ModelProject.prototype;
        if (!proto) return;
        const select = proto.select, thumbnail = proto.updateThumbnail;
        // Keep the complete select call so other plugins can wrap it in either
        // installation order. Only UV render scheduling is held temporarily.
        if (typeof select === 'function') {
            patch(proto, 'select', function() {
                if (!installed || switching || this === Project || this.locked || Project?.locked ||
                    this.EditSession || Project?.EditSession || !ModelProject.all.includes(this) ||
                    this.elements.length < 1024) return select.apply(this, arguments);
                const stats = {elements: this.elements.length, project: this.uuid};
                const state = switching = {project: this, stats};
                let uv;
                const start = performance.now();
                try {
                    // 4.12 stores display_uv per tab. Newer releases share it.
                    uv = deferOpeningUV(this, this.display_uv);
                    const result = select.apply(this, arguments);
                    if (Project === this && result !== false) {
                        uv?.loaded(this, stats);
                        stats.selectMs = Math.round((performance.now() - start) * 10) / 10;
                        lastSwitch = stats;
                    } else uv?.release();
                    return result;
                } catch (error) {
                    uv?.release();
                    throw error;
                } finally {
                    if (switching === state) switching = null;
                }
            }, releases);
        }
        if (!source(thumbnail).includes('this.thumbnail=Preview.selected.canvas.toDataURL()') ||
            !source(thumbnail).includes('Format.image_editor')) return;
        patch(proto, 'updateThumbnail', function() {
            const canvas = Preview.selected?.canvas;
            if (!installed || arguments.length || this !== Project || this.EditSession || this.elements.length < 1024 ||
                Format.image_editor || !(canvas instanceof HTMLCanvasElement) ||
                !canvas.width || !canvas.height || (canvas.width <= 480 && canvas.height <= 270)) {
                return thumbnail.apply(this, arguments);
            }
            const small = document.createElement('canvas'), start = performance.now();
            try {
                const scale = Math.min(480 / canvas.width, 270 / canvas.height);
                small.width = Math.max(1, Math.round(canvas.width * scale));
                small.height = Math.max(1, Math.round(canvas.height * scale));
                const ctx = small.getContext('2d');
                if (ctx) {
                    ctx.drawImage(canvas, 0, 0, small.width, small.height);
                    const image = small.toDataURL();
                    if (image.startsWith('data:image/png;')) {
                        this.thumbnail = image;
                        if (switching) {
                            switching.stats.thumbnailPixels = small.width * small.height;
                            switching.stats.thumbnailMs = Math.round((performance.now() - start) * 10) / 10;
                        }
                        return;
                    }
                }
            } catch {
                // Let the native implementation handle unsupported canvases.
            } finally {
                small.width = small.height = 0;
            }
            return thumbnail.apply(this, arguments);
        }, releases);
    }

    const thumbnailProjects = new Map();
    let nativeThumbnail;

    function forgetThumbnail(entry) {
        entry.listener?.delete();
        cancelAnimationFrame(entry.raf);
        clearTimeout(entry.timer);
        clearTimeout(entry.expiry);
        if (thumbnailProjects.get(entry.project) === entry) thumbnailProjects.delete(entry.project);
    }

    function trackThumbnail(session) {
        if (!nativeThumbnail || !session.project.getProjectMemory?.()?.path) return;
        const project = session.project;
        const previous = thumbnailProjects.get(project);
        if (previous) forgetThumbnail(previous);
        const entry = {project, path: project.getProjectMemory().path, stats: session.stats,
            flushed: false, frameYielded: false};
        thumbnailProjects.set(project, entry);
        Vue.nextTick(() => { entry.flushed = true; });
        entry.listener = Blockbench.on('render_frame', () => {
            if (Project !== project || !entry.flushed || entry.rendered ||
                !Preview.selected?.canvas?.isConnected) return;
            entry.rendered = true;
            // A GPU submission alone does not give the compositor a chance
            // to display the frame. Yield across the following RAF and task.
            entry.raf = requestAnimationFrame(() => {
                entry.timer = setTimeout(() => {
                    entry.frameYielded = true;
                    entry.run?.();
                }, 0);
            });
        });
        entry.expiry = setTimeout(() => {
            if (entry.run) entry.run();
            else forgetThumbnail(entry);
        }, 3000);
    }

    // A recent-project thumbnail otherwise uploads every native Mesh to a
    // second WebGL context. Render its original camera into a small target
    // on the viewport renderer, reusing the existing GPU buffers/programs.
    // Keep the stock screenshot wrapper, gizmo handling and write callback.
    function shareThumbnailRenderer(entry, cleanup) {
        if (typeof MediaPreview === 'undefined' || String(THREE.REVISION) !== '129') return;
        const media = MediaPreview, preview = Preview.selected;
        const renderer = preview?.renderer, other = media.renderer;
        const render = media.render, screenshot = media.screenshot;
        if (!renderer || renderer === other || !preview.canvas.isConnected ||
            renderer.getRenderTarget() || renderer.xr?.enabled || other.xr?.enabled ||
            Canvas.scene.background?.isCubeTexture || media.css_renderer ||
            !source(render).includes('this.controls.update()') ||
            !source(render).includes('this.renderer.render(') ||
            !source(screenshot).includes('.screenshotPreview(this,') ||
            !source(Screencam.screenshotPreview).includes('.canvas.toDataURL()') ||
            !source(renderer.render).includes('.onBeforeRender(') ||
            !source(other.render).includes('.onBeforeRender(')) return;
        for (const key of ['outputEncoding', 'toneMapping', 'toneMappingExposure', 'physicallyCorrectLights',
            'autoClear', 'autoClearColor', 'autoClearDepth', 'autoClearStencil',
            'localClippingEnabled', 'sortObjects', 'gammaFactor']) {
            if (renderer[key] !== other[key]) return;
        }
        if (renderer.shadowMap.enabled || other.shadowMap.enabled ||
            renderer.clippingPlanes.length || other.clippingPlanes.length) return;
        let customHook = false;
        Canvas.scene.traverseVisible(object => {
            if (object.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender ||
                object.onAfterRender !== THREE.Object3D.prototype.onAfterRender) customHook = true;
        });
        if (customHook) return;
        const gl = renderer.getContext(), otherGL = other.getContext();
        if (gl.isContextLost() || otherGL.isContextLost()) return;
        const attributes = otherGL.getContextAttributes();
        if (gl.getContextAttributes().premultipliedAlpha !== attributes.premultipliedAlpha) return;
        const samples = attributes.antialias ? otherGL.getParameter(otherGL.SAMPLES) : 0;
        if (samples && (!renderer.capabilities.isWebGL2 || !THREE.WebGLMultisampleRenderTarget)) return;
        const Target = samples ? THREE.WebGLMultisampleRenderTarget : THREE.WebGLRenderTarget;
        let image;
        const temporary = [];
        const patchedRender = patch(media, 'render', function() {
            if (this !== media || arguments.length || Project !== entry.project) return render.apply(this, arguments);
            const width = media.canvas.width, height = media.canvas.height;
            if (!width || !height || width * height > 1024 * 1024) return render.apply(this, arguments);
            image = null;
            let target, failed = false;
            const viewport = renderer.getViewport(new THREE.Vector4());
            const scissor = renderer.getScissor(new THREE.Vector4());
            const scissorTest = renderer.getScissorTest();
            const color = renderer.getClearColor(new THREE.Color()).clone(), alpha = renderer.getClearAlpha();
            try {
                target = new Target(width, height, {encoding: other.outputEncoding,
                    depthBuffer: attributes.depth, stencilBuffer: attributes.stencil});
                if (samples) target.samples = samples;
                renderer.setClearColor(other.getClearColor(new THREE.Color()), other.getClearAlpha());
                renderer.setRenderTarget(target);
                if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete thumbnail target');
                media.renderer = renderer;
                render.call(media);
                // r129 readRenderTargetPixels logs an incomplete resolve
                // framebuffer instead of throwing. Check that target too.
                renderer.setRenderTarget(null);
                const framebuffer = renderer.properties.get(target).__webglFramebuffer;
                gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
                const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                if (!complete || gl.isContextLost()) throw new Error('Incomplete thumbnail resolve target');
                const pixels = new Uint8Array(width * height * 4);
                renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const context = canvas.getContext('2d'), frame = context.createImageData(width, height);
                for (let y = 0; y < height; y++) {
                    const row = (height - y - 1) * width * 4;
                    for (let x = 0; x < width * 4; x += 4) {
                        const src = row + x, dst = y * width * 4 + x, a = pixels[src + 3];
                        // Canvas PNG export unpremultiplies the drawing buffer.
                        const scale = attributes.premultipliedAlpha && a ? 255 / a : 1;
                        frame.data[dst] = pixels[src] * scale;
                        frame.data[dst + 1] = pixels[src + 1] * scale;
                        frame.data[dst + 2] = pixels[src + 2] * scale;
                        frame.data[dst + 3] = a;
                    }
                }
                context.putImageData(frame, 0, 0);
                image = canvas.toDataURL();
                entry.stats.sharedThumbnail = true;
            } catch (error) {
                failed = true;
                entry.stats.thumbnailFallback = true;
            } finally {
                media.renderer = other;
                renderer.setRenderTarget(null);
                renderer.setViewport(viewport);
                renderer.setScissor(scissor);
                renderer.setScissorTest(scissorTest);
                renderer.setClearColor(color, alpha);
                target?.dispose();
            }
            if (failed) return render.apply(this, arguments);
        }, temporary);
        const toDataURL = media.canvas.toDataURL;
        const patchedExport = patchedRender && patch(media.canvas, 'toDataURL', function() {
            if (this === media.canvas && !arguments.length && image) return image;
            return toDataURL.apply(this, arguments);
        }, temporary);
        if (!patchedExport) restore(temporary);
        else cleanup.push(() => restore(temporary));
    }

    function runThumbnail(entry, receiver, args) {
        const cleanup = [], start = performance.now();
        try {
            const bounds = Canvas.getModelBoundingBox;
            if (source(nativeThumbnail).includes('.getModelBoundingBox()') &&
                source(nativeThumbnail).includes('.getModelSize()') &&
                source(Canvas.getModelSize).includes('.getModelBoundingBox()') &&
                source(bounds).includes('.expandByObject(')) {
                let box;
                patch(Canvas, 'getModelBoundingBox', function() {
                    if (this !== Canvas || arguments.length || Project !== entry.project) return bounds.apply(this, arguments);
                    if (box) { entry.stats.reusedThumbnailBounds = true; return box.clone(); }
                    const result = bounds.call(this);
                    box = result.clone();
                    return result;
                }, cleanup);
            }
            shareThumbnailRenderer(entry, cleanup);
            return nativeThumbnail.apply(receiver, args);
        } finally {
            restore(cleanup);
            entry.stats.thumbnailSyncMs = Math.round((performance.now() - start) * 10) / 10;
        }
    }

    function installThumbnails() {
        const original = window.updateRecentProjectThumbnail;
        if (typeof original !== 'function' || !source(original).includes('MediaPreview.screenshot(') ||
            !source(original).includes('update_recent_project_thumbnail')) return;
        nativeThumbnail = original;
        patch(window, 'updateRecentProjectThumbnail', function() {
            const entry = thumbnailProjects.get(Project);
            if (!installed || !entry || entry.path !== Project.getProjectMemory?.()?.path || arguments.length) {
                return original.apply(this, arguments);
            }
            if (entry.promise) return entry.promise;
            const receiver = this, args = arguments;
            entry.promise = new Promise((resolve, reject) => {
                entry.run = () => {
                    forgetThumbnail(entry);
                    entry.run = null;
                    if (Project !== entry.project || entry.path !== Project.getProjectMemory?.()?.path) return resolve();
                    try { resolve(runThumbnail(entry, receiver, args)); }
                    catch (error) { reject(error); }
                };
                if (entry.frameYielded) entry.run();
            });
            return entry.promise;
        }, releases);
    }

    function install(format) {
        const codec = Codecs[format];
        const parse = codec?.parse;
        const code = source(parse);
        if (!parse || (format === 'project' && !code.includes('OutlinerElement.fromSave(')) ||
            (format === 'java_block' && !code.includes('newCube(')) ||
            (format === 'bedrock' && !code.includes('minecraft:geometry'))) return;
        function optimized(model, path, options) {
            if (!installed || loading || this !== codec || !Project || Project.EditSession ||
                options === true || options?.import_to_current_project || options?.collection ||
                model?.skin_model || countInput(format, model) < minimum ||
                !usable(Project.elements) || !usable(Outliner.root) || Group.all.length ||
                Outliner.elements !== Project.elements || !stockRegistration()) {
                return parse.apply(this, arguments);
            }
            const stats = {format, elements: 0, indexed: 0, batchedRoot: false, geometryUpdates: 0, boxBounds: 0, boxCopies: 0};
            const session = {project: Project, root: Outliner.root, elements: Project.elements,
                format, model, stats, treeStarted: false, live: true};
            const cleanup = [];
            loading = true;
            parsing = session;
            const start = performance.now();
            try {
                accelerateRegistration(session, cleanup);
                if (format === 'project') accelerateOutliner(session, cleanup);
                accelerateGeometry(session, cleanup);
                const result = parse.apply(this, arguments);
                stats.elements = session.elements.length;
                stats.reusedGrid = !!(opening && opening.model === model && opening.reused);
                stats.parseMs = Math.round((performance.now() - start) * 10) / 10;
                last = stats;
                if (opening?.model === model) opening.stats = stats;
                trackThumbnail(session);
                return result;
            } finally {
                session.live = false;
                session.model = null;
                loading = false;
                if (parsing === session) parsing = null;
                restore(cleanup);
            }
        }
        if (patch(codec, 'parse', optimized, releases) && format === 'project') installProjectSetup(codec);
    }

    Plugin.register(id, {
        title: 'Model Load Optimizer',
        author: 'AI Assistant',
        description: '自动加速大型模型的加载、贴图刷新和项目切换，保留原生编辑和预览。无需安装 MCMO。',
        icon: 'speed',
        version: '1.0.0',
        variant: 'both',
        min_version: '4.12.0',
        onload() {
            installed = true;
            installThumbnails();
            installTextureRefresh();
            installSessionSwitch();
            for (const format of ['project', 'java_block', 'bedrock']) install(format);
            window.__model_load_optimizer = api;
        },
        onunload() {
            installed = false;
            for (const pending of pendingUV) pending.release();
            for (const entry of thumbnailProjects.values()) {
                if (entry.run) entry.run();
                else forgetThumbnail(entry);
            }
            nativeThumbnail = null;
            unitBox?.dispose();
            unitBox = null;
            restore(releases);
            if (window.__model_load_optimizer === api) delete window.__model_load_optimizer;
            last = null;
            lastSwitch = null;
        }
    });
})();
