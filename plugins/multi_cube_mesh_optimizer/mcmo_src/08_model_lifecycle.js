    function attachChunkMesh(chunk, mesh, scene) {
        if (!mesh) return;
        if (chunk && chunk.animation_proxy && chunk.parent && typeof chunk.parent.add === 'function') {
            chunk.parent.add(mesh);
            mesh.position.set(0, 0, 0);
            mesh.rotation.set(0, 0, 0);
            mesh.scale.set(1, 1, 1);
            mesh.updateMatrix();
            mesh.updateMatrixWorld && mesh.updateMatrixWorld(true);
        } else if (isDisplayModeActive()) {
            const modelRoot = safe(() => typeof Project !== 'undefined' && Project.model_3d, null);
            if (modelRoot) {
                modelRoot.add(mesh);
                mesh.position.set(0, 0, 0);
                mesh.rotation.set(0, 0, 0);
                mesh.scale.set(1, 1, 1);
                mesh.updateMatrix();
                mesh.updateMatrixWorld && mesh.updateMatrixWorld(true);
            } else if (scene) {
                scene.add(mesh);
            }
        } else if (scene) {
            scene.add(mesh);
        }
    }

    function optimizeModel(silent) {
        const started = performance.now();
        applyCompatibilitySafeSettings();
        if (isNativePrecisionToolSelected()) {
            if (state.enabled) restoreAllCubes();
            state.edit_mode = true;
            mcmo_last_native_precision_tool_id = '';
            syncNativePrecisionToolBypass();
            if (!silent) quick('刀具/顶点捕捉使用原生 Cube，离开工具后再重新优化');
            return;
        }
        disposeOptimizedMeshes();
        restoreAllCubes();

        const cubes = collectCubes();
        if (!cubes.length) {
            if (!silent) quick('没有可优化的 Cube');
            return;
        }
        const scene = getPreviewScene();
        if (!scene) {
            quick('无法找到 three.js 预览 Scene');
            return;
        }

        const chunks = createChunks(cubes);
        let mesh_count = 0;
        chunks.forEach(chunk => {
            const meshes = buildMeshesForChunk(chunk);
            chunk.meshes = meshes;
            meshes.forEach(mesh => {
                attachChunkMesh(chunk, mesh, scene);
                state.optimized_meshes.push(mesh);
                mesh_count++;
            });
        });

        state.chunks = chunks;
        state.restored_chunks.clear();
        disposeSelectionPreviewMesh();
        hideCubes(cubes);
        state.enabled = true;
        // 优化后可能仍保留旧选择。清掉旧选择，避免轻量 Hover Box 被“已有选中 Cube”逻辑隐藏。
        if (!shouldUseAnimationProxyMode()) {
            safe(() => {
                if (typeof unselectAll === 'function') unselectAll();
                if (typeof Cube !== 'undefined' && Array.isArray(Cube.selected)) Cube.selected.length = 0;
                if (typeof selected !== 'undefined' && Array.isArray(selected)) selected.length = 0;
                if (typeof Outliner !== 'undefined' && Array.isArray(Outliner.selected)) Outliner.selected.length = 0;
            });
        }
        state.edit_mode = false;
        syncRuntimeHooks();
        if (state.settings.async_pick_enabled && !shouldUseAnimationProxyMode()) buildAsyncPickIndexAsync(cubes);
        startDetachGuard(1200);
        state.last_cube_count = cubes.length;
        state.last_chunk_count = chunks.size;
        state.last_build_time = Math.round(performance.now() - started);
        mcmo_cube_collection_signature = getCubeCollectionSignature();
        mcmo_cube_collection_scan_time = nowMs();
        prewarmOptimizedMeshes();

        if (!silent) {
            quick(`已优化 ${cubes.length} 个 Cube，${chunks.size} 个 Chunk，${mesh_count} 个 Mesh，用时 ${state.last_build_time}ms，模式 ${state.settings.build_mode}，隐藏 ${state.settings.hide_mode}`);
        }
        log('optimize done', { cubes: cubes.length, chunks: chunks.size, meshes: mesh_count, time: state.last_build_time, build_mode: state.settings.build_mode });
    }

    function restoreModel(silent) {
        update_timer = cancelTimer(update_timer);
        async_pick_timer = cancelTimer(async_pick_timer);
        deferred_outliner_update_timer = cancelTimer(deferred_outliner_update_timer);
        smooth_edit_ui_flush_timer = cancelTimer(smooth_edit_ui_flush_timer);
        animation_proxy_mode_timer = cancelTimer(animation_proxy_mode_timer);
        deferred_update_selection_timer = cancelTimer(deferred_update_selection_timer);
        deferred_update_selection_options = null;
        deferred_interface_timer = cancelTimer(deferred_interface_timer);
        deferred_interface_flags = null;
        mcmo_cube_collection_sync_timer = cancelTimer(mcmo_cube_collection_sync_timer);
        mcmo_cube_collection_signature = '';
        mcmo_cube_collection_scan_time = 0;
        cancelEditChunkSync();
        deferred_view_update_raf = cancelFrame(deferred_view_update_raf);
        async_pick_busy = false;
        restoreOutlinerAfterEditDrag();
        setNativePrecisionNavigationProxy(false);
        uninstallNativePrecisionNavigationListener();
        uninstallNativePrecisionControlsListener();
        uninstallNativePrecisionNavigationRaycastSuppressor();
        mcmo_native_precision_bypass_active = false;
        paint_mode_native_bypass_active = false;
        mcmo_last_native_precision_tool_id = '';
        mcmo_native_precision_reoptimizing = false;
        mcmo_native_precision_runtime_suspended = false;
        mcmo_native_precision_camera_signature = '';
        mcmo_native_precision_camera_values = null;
        mcmo_native_precision_camera_change_time = 0;
        mcmo_native_precision_runtime_dirty = false;
        mcmo_native_precision_exit_timer = cancelTimer(mcmo_native_precision_exit_timer);
        mcmo_native_precision_navigation_wheel_timer = cancelTimer(mcmo_native_precision_navigation_wheel_timer);
        mcmo_native_precision_selection_refreshing = false;
        stopDetachGuard();
        uninstallNavigationLODListeners();
        uninstallNavigationPerfPatch();
        uninstallHoverMousemoveSuppressor();
        uninstallEditDragThrottleListeners();
        uninstallEditUpdateDeferPatch();
        uninstallSmoothEditUIPatch();
        uninstallSmoothUpdateSelectionPatch();
        uninstallSmoothInterfacePatch();
        uninstallUVSelectionContextPatch();
        uninstallTransformGizmoAreaSelectGuardPatch();
        uninstallTransformGizmoDragHoverMutePatch();
        uninstallTransformGizmoRectCachePatch();
        uninstallTransformGizmoHoverPatch();
        uninstallAsyncPickClickHandler();
        uninstallPaintModeRaycastPatch();
        uninstallPaintModePerfPatch();
        setOptimizedMeshesLOD(false);
        uninstallHighlightErrorSuppressor();
        uninstallCubeHighlightPatch();
        uninstallRaycasterPatch();
        uninstallAnimationRaycastPatch();
        disposeOptimizedMeshes();
        restoreAllCubes();
        state.chunks.clear();
        state.restored_chunks.clear();
        async_pick_index = null;
        last_async_pick = null;
        native_transform_async_pick_suppress_active = false;
        state.edit_mode = false;
        state.enabled = false;
        navigation_selection_stash = null;
        dom_event_cleanups.forEach(fn => safe(fn));
        dom_event_cleanups = [];
        navigation_event_cleanups.forEach(fn => safe(fn));
        navigation_event_cleanups = [];
        disposeLightweightHoverHighlight();
        disposeSelectionPreviewMesh();
        if (!silent) quick('已恢复 Cube 渲染');
    }

    function rebuildOptimized(silent) {
        if (!state.enabled) return;
        optimizeModel(silent);
    }

    function scheduleAsyncPickIndexRebuild(delay) {
        if (!state.enabled || !state.settings.async_pick_enabled) return;
        if (shouldUseAnimationProxyMode()) return;
        clearTimeout(async_pick_timer);
        async_pick_timer = setTimeout(() => {
            async_pick_timer = null;
            if (!state.enabled || !state.settings.async_pick_enabled) return;
            if (shouldUseAnimationProxyMode()) return;
            const now = nowMs();
            if (now < undo_redo_suppress_until) {
                scheduleAsyncPickIndexRebuild(undo_redo_suppress_until - now + 50);
                return;
            }
            buildAsyncPickIndexAsync(collectCubes());
        }, Math.max(0, Number(delay) || 0));
    }

    function handleRenderFrameForDragScheduler() {
        const animationProxyRuntime = shouldUseAnimationProxyMode();
        const precisionMaintenanceNeeded = mcmo_native_precision_bypass_active || paint_mode_native_bypass_active || isCubeEditContextActive() || isNativePrecisionToolSelected();
        if (!animationProxyRuntime) {
            scanCubeCollectionChanges(false);
        }
        if (!animationProxyRuntime || precisionMaintenanceNeeded) {
            syncPaintModeNativeBypass();
            syncNativePrecisionToolBypass();
            ensureNativePrecisionBypassRuntime();
            syncNativePrecisionCameraNavigation();
            syncPrecisionToolState();
        }
        // 导航拖动中不要逐帧 flush updateSceneScale。
        // 有选中元素时 updateSceneScale 会触发 Transformer.update / pivot / 选择辅助刷新，
        // 这是“选中后仍比未选中拖视角慢”的核心差异之一；松手时 setNavigationDragActive(false) 会统一 flush 一次。
        if (!navigation_drag_active) flushDeferredNavigationSceneScale();
        // -6 模式把拖动事件排到 Blockbench render_frame 后消费，避免在 Preview.render() 调用栈内
        // 派发 mousemove 造成 render/change/update 的递归拥塞。下一帧会显示最新相机状态。
        if (!drag_synthetic_raf || !drag_synthetic_raf.mcmo_render_frame_wait) return;
        if (!drag_synthetic_last_event || !state.enabled) {
            drag_synthetic_raf = null;
            return;
        }
        dispatchSyntheticDragMoveNow();
    }

    function handleUndoRedo() {
        if (!state.enabled) return;
        const now = nowMs();
        const suppress = Math.max(0, Number(state.settings.suppress_undo_redo_rebuild_ms) || 0);
        undo_redo_suppress_until = now + suppress;

        // 连续 Ctrl+Z / Ctrl+Y 时绝对不能在每一步触发重建、自动恢复、选择刷新或 hover 拾取，
        // 否则 Undo 栈会表现为“卡住，只能撤一步”。这里只做取消排队任务和延迟刷新轻量索引。
        cancelUpdateTimer();
        async_pick_timer = cancelTimer(async_pick_timer);
        async_pick_busy = false;
        last_async_pick = null;
        disposeLightweightHoverHighlight();
        clearBlockbenchHoverState();

        // Undo/Redo 可能改变 cube from/to、rotation、group 关系。等用户停止连续撤销后再异步重建拾取索引。
        scheduleAsyncPickIndexRebuild(suppress + 80);

        // Undo/Redo 后必须立即同步合并 chunk mesh，否则用户看到的合并 mesh 仍是旧位置，
        // 表现为“撤销不实时变化，需要重新选中才更新”。这里通过 finished_edit 的同一条路径
        // 触发：先标记当前选中相关的 chunk dirty，再重建（不进入 edit_mode 也能跑，因为我们
        // 把 rebuildDirtyChunkMeshesPreserveRestored 的 edit_mode 守卫在此处临时绕过）。
        safe(() => {
            if (navigation_drag_active) return;
            const affected = [];
            if (typeof Cube !== 'undefined' && Array.isArray(Cube.all)) {
                Cube.all.forEach(c => { if (c && c.mesh) affected.push(c); });
            }
            if (!affected.length) return;
            // 直接全量按 chunk 重建：在大模型下也只需重建少量 chunk（root 模式下就是 1 个）。
            // 简单可靠，避免漏掉 Undo 涉及到的非选中 cube。
            const ids = new Set();
            state.chunks.forEach(chunk => ids.add(chunk.id));
            ids.forEach(id => state.restored_chunks.add(id));
            const prevEditMode = state.edit_mode;
            state.edit_mode = true;
            try { rebuildDirtyChunkMeshesPreserveRestored(affected, true); }
            finally { state.edit_mode = prevEditMode; }
        });
    }

    function handleFinishedEditChunkSync() {
        if (!state.enabled) return;
        if (isNativePrecisionToolSelected()) return;
        if (!isCubeEditContextActive()) return;
        scanCubeCollectionChanges(true);
        if (navigation_drag_active) return;
        const now = nowMs();
        if (now < undo_redo_suppress_until) return;
        const suppressMs = Math.min(220, Math.max(120, Number(state.settings.suspend_async_pick_after_edit_drag_ms) || 0));
        async_pick_suppress_until = Math.max(async_pick_suppress_until || 0, now + suppressMs);
        direct_pick_selection_suppress_until = Math.max(direct_pick_selection_suppress_until || 0, now + suppressMs);
        const cubes = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
        if (!cubes.length) {
            returnDirectEditToViewAfterUnselect();
            return;
        }
        restorePreviouslyRestoredCubesExcept(cubes);
        // 普通选中 + 原生 rotate/resize/move 后 Blockbench 派发 finished_edit。
        // 此时 chunk 仍是旧的合并 mesh；标记并重建受影响 chunk 的非选中部分。
        scheduleEditChunkSync(cubes, state.settings.defer_chunk_sync_after_edit_ms, !isSmoothEditOperationMode());
        scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
        setHoverRecoveryWindow();
    }

    function scheduleRebuild() {
        if (!state.enabled) return;
        if (isNativePrecisionToolSelected()) return;
        const now = nowMs();
        if (now < undo_redo_suppress_until) return;
        if (state.edit_mode && !isCubeEditContextActive()) return;
        if (state.edit_mode && state.restored_chunks.size) {
            if (state.settings.auto_rebuild_restored_group_after_edit) {
                scheduleUpdateTimer(() => {
                    rebuildRestoredChunks(true);
                    if (state.settings.auto_return_view_after_edit) exitEditMode(true);
                }, Math.max(20, Number(state.settings.rebuild_debounce) || 150));
            } else {
                // 默认不把真实 Cube 收回，但要同步合并代理，避免旧 mesh 残影/重复显示。
                if (isSmoothEditOperationMode()) {
                    const selectedCubes = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
                    if (selectedCubes.length) scheduleEditChunkSync(selectedCubes, state.settings.defer_chunk_sync_after_edit_ms, false);
                    return;
                }
                scheduleUpdateTimer(() => {
                    rebuildDirtyChunkMeshesPreserveRestored(null, true);
                }, Math.max(20, Math.min(250, Number(state.settings.rebuild_debounce) || 120)));
            }
            return;
        }
        if (!state.settings.auto_rebuild_after_edit) return;
        scheduleUpdateTimer(() => rebuildOptimized(true), Math.max(20, Number(state.settings.rebuild_debounce) || 150));
    }

    function clearSelectionHelperResidue() {
        // 有些选择辅助对象在取消选择后仍会残留 visible/挂在场景里一小段时间，
        // 导致“取消选中后仍有点卡”。这里在选择变化后做一次轻量清理，只隐藏没有有效选择时的 helper。
        if (navigation_drag_active) return;
        safe(() => {
            const hasSelection = typeof Outliner !== 'undefined' && Array.isArray(Outliner.selected) && Outliner.selected.length > 0;
            if (hasSelection || typeof Canvas === 'undefined') return;
            [Canvas.outlines, Canvas.hover_helper_line, Canvas.hover_helper_vertex, Canvas.brush_outline].forEach(obj => {
                if (obj && typeof obj.visible === 'boolean') obj.visible = false;
            });
        });
    }

    function clearStaleNativeEditTransformState() {
        if (!isCubeEditContextActive()) return false;
        if (fast_move_active) return false;
        if (!edit_transform_active && !native_edit_transform_active) return false;
        if (safe(() => typeof Transformer !== 'undefined' && Transformer && Transformer.dragging, false)) return false;
        edit_transform_active = false;
        native_edit_transform_active = false;
        native_edit_transform_moved = false;
        transform_gizmo_rect_cache = null;
        restoreOutlinerAfterEditDrag();
        restoreTempHiddenDuringEditDrag();
        return true;
    }

    function returnDirectEditToViewAfterUnselect() {
        // 这不是用户取消选择，绝对不能触发“收回真实 Cube / 重建 chunk”，否则拖视角中途会同步重建导致更卡。
        if (navigation_drag_active) return;
        if (!state.enabled || !state.edit_mode || fast_move_active) return;
        if (!isCubeEditContextActive()) return;
        clearStaleNativeEditTransformState();
        const selected_cubes = getEffectiveSelectedCubesForMCMO();
        if (selected_cubes.length) return;
        restorePreviouslyRestoredCubesExcept([]);
        state.edit_mode = false;
        syncRuntimeHooks();
        disposeLightweightHoverHighlight();
        disposeSelectionPreviewMesh();
        clearBlockbenchHoverState();
        scheduleViewUpdate();
        return;
        // 取消选中后回到查看路径：把少量已恢复 Cube 重新隐藏，但不强制全量重建。
        // 对 root chunk 来说，合并代理本来仍在显示；只要收回真实 Cube，手感就应恢复到无选中状态。
        safe(() => {
            const collapsed = [];
            if (typeof Cube !== 'undefined' && Array.isArray(Cube.all)) {
                Cube.all.forEach(cube => {
                    if (cube && cube.mesh && !state.hidden_cubes.has(cube)) {
                        hideCube(cube);
                        collapsed.push(cube);
                    }
                });
            }
            // 取消所有选择时，必须先在 edit_mode=true 的状态下把刚收回的真实 cube 烘回 chunk mesh，
            // 再退出编辑模式；否则 rebuildDirtyChunkMeshesPreserveRestored 会因非编辑模式直接 return。
            if (collapsed.length) {
                if (isSmoothEditOperationMode() && !(state.restored_chunks && state.restored_chunks.size)) {
                    scheduleEditChunkSync(collapsed, state.settings.defer_chunk_sync_after_edit_ms, false);
                } else {
                    markChunksForCubes(collapsed);
                    rebuildDirtyChunkMeshesPreserveRestored(collapsed, true);
                }
            }
        });
        state.edit_mode = false;
        syncRuntimeHooks();
        disposeLightweightHoverHighlight();
        disposeSelectionPreviewMesh();
        clearBlockbenchHoverState();
        scheduleViewUpdate();
    }

    function scheduleAutoRestoreSelectedGroup() {
        if (shouldUseAnimationProxyMode()) return;
        if (mcmo_selection_restore_active) return;
        restoreSmoothUVPanelAfterSuppress();
        if (isNativePrecisionToolSelected()) return;
        noteUVSelectionContextIfAppropriate();
        if (state.edit_mode && !isCubeEditContextActive()) return;
        // 导航拖动期间插件会拦截更新等操作，让 Blockbench 完全走未选中预览路径。
        // 此时 update_selection 事件如果继续进入自动恢复/自动收回逻辑，
        // 进而触发 hideCube + rebuildDirtyChunkMeshesPreserveRestored，同步重建正是拖视角卡顿来源。
        if (navigation_drag_active) return;
        if (edit_transform_active || native_edit_transform_active) {
            if (!clearStaleNativeEditTransformState()) return;
        }
        if (isNativeTransformDragStateActive()) return;
        if (safe(() => typeof Pressing !== 'undefined' && Pressing && Pressing.overrides && Pressing.overrides.alt, false)) return;
        const now = nowMs();
        if (now < direct_pick_selection_suppress_until) {
            if (state.edit_mode) syncSelectedCubesNativeShellNow();
            else {
                const selected_cubes = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
                if (state.enabled && state.settings.auto_restore_group_on_select && selected_cubes.length) {
                    enterEditMode(true, false);
                    syncSelectedCubesNativeShellNow(selected_cubes);
                } else {
                    scheduleOutlinerUpdate(state.settings.defer_selection_ui_after_pick_ms);
                    scheduleViewUpdate();
                }
            }
            return;
        }
        clearSelectionHelperResidue();
        if (state.edit_mode && !isCubeEditContextActive()) return;
        if (state.edit_mode) {
            cancelUpdateTimer();
            if (!state.enabled || fast_move_active || edit_transform_active) return;
            const selected_cubes = getEffectiveSelectedCubesForMCMO();
            if (!syncSelectedCubesNativeShellNow(selected_cubes)) return;

            // 只有显式“恢复选中所在组”这类路径留下了 restored_chunks 时，才保持局部代理同步。
            // 普通点击/选择不设置 restored_chunks，因此不会触发大 chunk 重建。
            if (state.restored_chunks && state.restored_chunks.size) {
                scheduleUpdateTimer(() => {
                    if (!state.enabled || fast_move_active || edit_transform_active) return;
                if (state.restored_chunks && state.restored_chunks.size) {
                    markChunksForCubes(selected_cubes);
                    rebuildDirtyChunkMeshesPreserveRestored(selected_cubes, true);
                }
                }, 60);
            }
            return;
        }
        if (!state.enabled || !state.settings.auto_restore_group_on_select) return;
        if (now < undo_redo_suppress_until) return;
        cancelUpdateTimer();
        const selected_cubes = getEffectiveSelectedCubesForMCMO().filter(c => c && c.mesh);
        if (!selected_cubes.length) return;

        // 重要：普通选择不再自动恢复整个 Group。
        // 之前这里调用 restoreSelectedGroupForEdit(true)，会切到 group chunk 并把选中所在组的大量真实 Cube 全部恢复出来；
        // 对 4000+ cube 模型来说，一旦选中元素，视角拖动就又回到大量真实 Cube + 原生 helper 的慢路径，表现为“预览优化失效”。
        // 现在只恢复当前选中 Cube（或 nearest_restore_count 配置的少量邻近 Cube），保持 root chunk 合并代理继续承担绝大部分渲染。
        enterEditMode(true, false);
        if (!syncSelectedCubesNativeShellNow(selected_cubes)) return;
        scheduleAsyncPickIndexRebuild(120);
    }

    function getSelectedCubes() {
        const out = [];
        const add = obj => {
            if (obj && typeof Cube !== 'undefined' && obj instanceof Cube && !out.includes(obj)) out.push(obj);
            else if (obj && obj.type === 'cube' && !out.includes(obj)) out.push(obj);
        };
        safe(() => { if (typeof Cube !== 'undefined' && Array.isArray(Cube.selected)) Cube.selected.forEach(add); });
        safe(() => { if (typeof selected !== 'undefined' && Array.isArray(selected)) selected.forEach(add); });
        safe(() => { if (typeof Outliner !== 'undefined' && Array.isArray(Outliner.selected)) Outliner.selected.forEach(add); });
        return out;
    }

    function noteUVSelectionContext(duration) {
        const now = nowMs();
        mcmo_uv_selection_context_until = Math.max(mcmo_uv_selection_context_until || 0, now + Math.max(0, Number(duration) || 700));
    }

    function noteUVSelectionContextIfAppropriate() {
        const isUVPanel = safe(() => typeof Prop !== 'undefined' && Prop && Prop.active_panel === 'uv', false);
        if (!isUVPanel) return;
        if (edit_transform_active || native_edit_transform_active || isNativeTransformInteractionActive()) return;
        if (safe(() => typeof Pressing !== 'undefined' && Pressing && Pressing.overrides && Pressing.overrides.alt, false)) return;
        noteUVSelectionContext(900);
    }

    function isUVSelectionContextActive() {
        const now = nowMs();
        return now < mcmo_uv_selection_context_until;
    }

    function getUVSelectedCubes() {
        return safe(() => {
            if (typeof UVEditor === 'undefined' || !UVEditor || typeof Cube === 'undefined' || !Array.isArray(Cube.all)) return [];
            return Cube.all.filter(cube => {
                if (!cube || cube.locked || cube.visibility === false || !cube.faces) return false;
                const faces = UVEditor.getSelectedFaces && UVEditor.getSelectedFaces(cube, false);
                return Array.isArray(faces) && faces.length > 0;
            });
        }, []);
    }

    function getEffectiveSelectedCubesForMCMO() {
        if (!isUVSelectionContextActive()) return getSelectedCubes();
        const uvSelected = getUVSelectedCubes();
        return uvSelected.length ? uvSelected : [];
    }

    function getRestoreRootGroup(cube) {
        let group = getCubeGroup(cube);
        let depth = Math.max(0, Number(state.settings.edit_restore_depth) || 0);
        while (group && depth-- > 0) {
            const parent = group.parent;
            if (parent && ((typeof Group !== 'undefined' && parent instanceof Group) || parent.type === 'group' || parent.children)) group = parent;
            else break;
        }
        return group;
    }

    function getGroupCubes(group, fallback_cube) {
        if (!group || !group.children) return fallback_cube ? [fallback_cube] : [];
        const result = [];
        const walk = children => {
            (children || []).forEach(child => {
                if (!child) return;
                if ((typeof Cube !== 'undefined' && child instanceof Cube) || child.type === 'cube') result.push(child);
                else if (child.children) walk(child.children);
            });
        };
        walk(group.children);
        return result;
    }

    function markChunksForCubes(cubes) {
        const ids = new Set();
        state.chunks.forEach(chunk => {
            if (chunk.cubes.some(c => cubes.includes(c))) ids.add(chunk.id);
        });
        ids.forEach(id => state.restored_chunks.add(id));
        return ids;
    }

    function hideChunkMeshesForCubes(cubes) {
        const ids = new Set();
        state.chunks.forEach(chunk => {
            if (chunk.cubes.some(c => cubes.includes(c))) {
                ids.add(chunk.id);
                const keepVisibleForSelectionPreview = selection_preview_cubes && chunk.cubes.some(c => selection_preview_cubes.has(c));
                if (!keepVisibleForSelectionPreview) chunk.meshes.forEach(mesh => { if (mesh) mesh.visible = false; });
            }
        });
        ids.forEach(id => state.restored_chunks.add(id));
        return ids;
    }

    function getRenderableHiddenCubesForChunk(chunk) {
        if (!chunk || !Array.isArray(chunk.cubes)) return [];
        return chunk.cubes.filter(c => state.hidden_cubes.has(c) && !selection_preview_cubes.has(c));
    }

    function rebuildChunkMeshesFromHiddenCubes(chunk, scene) {
        if (!chunk || !scene) return 0;
        removeMeshesFromChunk(chunk);
        const hiddenCubes = getRenderableHiddenCubesForChunk(chunk);
        if (!hiddenCubes.length) {
            chunk.meshes = [];
            return 0;
        }
        const tempChunk = Object.assign({}, chunk, {
            name: chunk.name,
            id: chunk.id,
            cubes: hiddenCubes,
            meshes: []
        });
        const meshes = buildMeshesForChunk(tempChunk);
        chunk.meshes = meshes;
        meshes.forEach(mesh => {
            attachChunkMesh(chunk, mesh, scene);
            state.optimized_meshes.push(mesh);
        });
        return meshes.length;
    }

    function enterEditMode(silent, forceGroupChunk) {
        if (!state.enabled) {
            if (forceGroupChunk) state.settings.chunk_mode = 'group';
            optimizeModel(true);
        }
        // 只有“按组恢复”才强制切到 group chunk。
        // 点击代理只恢复最近/单个 Cube 时继续保持 root chunk，否则选中一次就从 root 切到 group，
        // 即使取消选中也会一直是更多 Mesh 的渲染路径，导致手感和无选中时不一致。
        if (forceGroupChunk && state.settings.chunk_mode !== 'group') {
            state.settings.chunk_mode = 'group';
            optimizeModel(true);
        }
        state.edit_mode = true;
        syncRuntimeHooks();
        if (!silent) quick('MCMO 编辑模式：已恢复原生 Cube 编辑路径');
    }

    function exitEditMode(silent) {
        if (!state.enabled) return;
        flushEditChunkSync('exit_edit_mode');
        restoreSmoothUVPanelAfterSuppress();
        rebuildRestoredChunks(true);
        state.edit_mode = false;
        syncRuntimeHooks();
        if (!silent) quick('MCMO 查看模式：已恢复代理预览');
    }

    function restoreSelectedGroupForEdit(silent) {
        enterEditMode(true, true);
        const selected_cubes = getSelectedCubes();
        if (!selected_cubes.length) {
            if (!silent) quick('请先在大纲或场景中选择一个 Cube，再恢复所在组');
            return;
        }
        const all_restore = getGroupRestoreSetForSelectedCubes(selected_cubes);
        if (!all_restore.length) return;
        activateNativeShellForCubes(all_restore);
        hideChunkMeshesForCubes(all_restore);
        safe(() => typeof Outliner !== 'undefined' && Outliner.update && Outliner.update());
        updateView();
        if (!silent) quick(`已恢复 ${all_restore.length} 个 Cube 供编辑；编辑完成后会自动重建并返回查看模式`);
    }

    function removeMeshesFromChunk(chunk) {
        if (!chunk || !chunk.meshes) return;
        chunk.meshes.forEach(mesh => safe(() => {
            const idx = state.optimized_meshes.indexOf(mesh);
            if (idx >= 0) state.optimized_meshes.splice(idx, 1);
            if (mesh.parent) mesh.parent.remove(mesh);
            if (mesh.userData && mesh.userData.mcmo_box) {
                const box = mesh.userData.mcmo_box;
                if (box.parent) box.parent.remove(box);
                if (box.geometry) box.geometry.dispose();
                if (box.material) box.material.dispose();
            }
            if (mesh.geometry) mesh.geometry.dispose();
        }));
        chunk.meshes = [];
    }

    function rebuildChunksByIds(ids, silent) {
        if (!state.enabled) return;
        if (navigation_drag_active) {
            // 导航拖动期间不要重建，避免卡顿
            return;
        }
        ids = (ids || []).filter(Boolean);
        if (!ids.length) return;
        const scene = getPreviewScene();
        if (!scene) return;
        let mesh_count = 0;
        ids.forEach(id => {
            const chunk = state.chunks.get(id);
            if (!chunk) return;
            mesh_count += rebuildChunkMeshesFromHiddenCubes(chunk, scene);
        });
        scheduleDetachGuard(1200);
        updateView();
        schedulePostBlockHoverRefresh(0);
        async_pick_index = null;
        scheduleAsyncPickIndexRebuild(80);
        if (!silent) quick(`已重建 ${ids.length} 个 Chunk / ${mesh_count} 个 Mesh`);
    }

    function rebuildRestoredChunks(silent) {
        if (!state.enabled || !state.restored_chunks.size) {
            if (!silent) quick('没有已恢复的组需要重建');
            return;
        }
        if (navigation_drag_active) {
            // 导航拖动期间不要重建，避免卡顿
            return;
        }
        disposeSelectionPreviewMesh();
        const scene = getPreviewScene();
        if (!scene) return;
        const ids = Array.from(state.restored_chunks);
        let cube_count = 0, mesh_count = 0;
        ids.forEach(id => {
            const chunk = state.chunks.get(id);
            if (!chunk) return;
            removeMeshesFromChunk(chunk);
            const meshes = buildMeshesForChunk(chunk);
            chunk.meshes = meshes;
            meshes.forEach(mesh => {
                attachChunkMesh(chunk, mesh, scene);
                state.optimized_meshes.push(mesh);
                mesh_count++;
            });
            hideCubes(chunk.cubes);
            cube_count += chunk.cubes.length;
        });
        state.restored_chunks.clear();
        scheduleDetachGuard(1200);
        updateView();
        schedulePostBlockHoverRefresh(0);
        async_pick_index = null;
        scheduleAsyncPickIndexRebuild(80);
        if (!silent) quick(`已重建 ${ids.length} 个组 / ${cube_count} 个 Cube / ${mesh_count} 个 Mesh`);
    }

    function rebuildDirtyChunkMeshesPreserveRestored(cubes, silent) {
        // 编辑模式下，真实 Cube 会被恢复出来直接显示；对应 Chunk 代理如果不更新，
        // 就会继续显示旧位置的合并 mesh。这里只重建受影响 chunk 的“仍隐藏 Cube”部分，
        // 排除当前已恢复/正在编辑的真实 Cube，避免新 mesh 与真实 Cube 重叠。
        if (!state.enabled || !isCubeEditContextActive()) return;
        if (navigation_drag_active) {
            // 导航拖动期间不要重建，避免卡顿
            return;
        }
        const scene = getPreviewScene();
        if (!scene) return;
        const ids = new Set();
        if (cubes && cubes.length) {
            state.chunks.forEach(chunk => {
                if (chunk.cubes.some(c => cubes.includes(c))) ids.add(chunk.id);
            });
        } else {
            state.restored_chunks.forEach(id => ids.add(id));
        }
        if (!ids.size) return;
        let mesh_count = 0;
        ids.forEach(id => {
            const chunk = state.chunks.get(id);
            if (!chunk) return;
            mesh_count += rebuildChunkMeshesFromHiddenCubes(chunk, scene);
            state.restored_chunks.add(id);
        });
        updateView();
        schedulePostBlockHoverRefresh(0);
        async_pick_index = null;
        scheduleAsyncPickIndexRebuild(80);
        if (!silent) quick(`已同步 ${ids.size} 个 Chunk Mesh / ${mesh_count} 个 Mesh`);
    }

    function collapseAllGroups() {
        if (typeof Group === 'undefined' || !Group.all) {
            quick('当前格式没有 Group.all');
            return;
        }
        Group.all.forEach(group => {
            if ('isOpen' in group) group.isOpen = false;
            if ('open' in group) group.open = false;
            if ('opened' in group) group.opened = false;
        });
        safe(() => typeof Outliner !== 'undefined' && Outliner.update && Outliner.update());
        quick('已尝试收起所有组');
    }

    function groupStats() {
        const cubes = collectCubes();
        const chunks = createChunks(cubes);
        const rows = [];
        chunks.forEach(chunk => {
            rows.push({ name: chunk.name, count: chunk.cubes.length, id: chunk.id });
        });
        rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
        return rows;
    }

    function openGroupManager() {
        const rows = groupStats();
        const html = rows.length
            ? `<div style="max-height:360px; overflow:auto;">
                <table style="width:100%; border-collapse:collapse;">
                    <thead><tr><th style="text-align:left;">组/Chunk</th><th style="text-align:right;">Cube 数</th></tr></thead>
                    <tbody>${rows.map(r => `<tr><td style="padding:4px 6px; border-top:1px solid var(--color-border);">${escapeHTML(r.name)}</td><td style="padding:4px 6px; text-align:right; border-top:1px solid var(--color-border);">${r.count}</td></tr>`).join('')}</tbody>
                </table>
              </div>`
            : '<p>没有可统计的 Cube。</p>';

        if (typeof Dialog === 'undefined') {
            quick(rows.map(r => `${r.name}: ${r.count}`).join(' | ') || '没有可统计的 Cube', 6000);
            return;
        }

        new Dialog({
            id: 'mcmo_group_manager',
            title: 'MCMO 组管理 / Chunk 统计',
            width: 520,
            lines: [
                `<p>当前采用按 Group 分 Chunk。这里替代不稳定的“大纲只显示组”CSS 方案。</p>`,
                html,
                `<p style="opacity:.75;">状态：${state.enabled ? '已优化' : '未优化'}；上次：${state.last_cube_count} Cube / ${state.last_chunk_count} Chunk / ${state.last_build_time}ms</p>`
            ],
            buttons: ['优化', '恢复', '收起所有组', '关闭'],
            onButton(button) {
                if (button === 0) optimizeModel(false);
                if (button === 1) restoreModel(false);
                if (button === 2) collapseAllGroups();
            }
        }).show();
    }

    function escapeHTML(str) {
        return String(str).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
    }

    function openSettingsDialog() {
        if (typeof Dialog === 'undefined') {
            quick('当前环境不支持设置对话框');
            return;
        }
        new Dialog({
            id: 'mcmo_settings_dialog_v05',
            title: '多 Cube Mesh 优化器设置',
            form: {
                build_mode: {
                    label: '构建',
                    type: 'select',
                    value: state.settings.build_mode,
                    options: {
                        simple: '普通合并',
                        culled_faces: '剔除内部面'
                    }
                },
                chunk_mode: {
                    label: 'Chunk',
                    type: 'select',
                    value: state.settings.chunk_mode,
                    options: {
                        root: '查看：少量 Mesh',
                        group: '编辑：按组分块'
                    }
                },
                edit_restore_depth: { label: '恢复层级', type: 'number', value: state.settings.edit_restore_depth, min: 0, max: 8 },
                edit_operation_mode: {
                    label: '编辑操作模式',
                    type: 'select',
                    value: state.settings.edit_operation_mode,
                    options: {
                        smooth: '流畅：延后编辑同步/UI刷新',
                        compatible: '兼容：同步原生行为'
                    }
                },
                defer_chunk_sync_after_edit_ms: { label: '编辑后延迟 Chunk 同步(ms)', type: 'number', value: state.settings.defer_chunk_sync_after_edit_ms, min: 0, max: 2000, step: 20 },
                defer_pick_index_after_edit_ms: { label: '编辑后延迟拾取索引(ms)', type: 'number', value: state.settings.defer_pick_index_after_edit_ms, min: 0, max: 3000, step: 50 },
                defer_update_selection_after_pick_ms: { label: '流畅模式：延迟 updateSelection(ms)', type: 'number', value: state.settings.defer_update_selection_after_pick_ms, min: 0, max: 2000, step: 20 },
                defer_interface_updates_during_smooth_edit_ms: { label: '流畅模式：延迟界面布局刷新(ms)', type: 'number', value: state.settings.defer_interface_updates_during_smooth_edit_ms, min: 0, max: 3000, step: 20 },
                suppress_transform_gizmo_hover_selection: { label: '流畅模式：跳过变换轴 Hover 选择刷新', type: 'checkbox', value: state.settings.suppress_transform_gizmo_hover_selection },
                suspend_uv_panel_during_smooth_edit: { label: '流畅模式：编辑时暂停 UV 面板刷新', type: 'checkbox', value: state.settings.suspend_uv_panel_during_smooth_edit },
                precision_tool_raycast_optimization: { label: '流畅模式：刀具/顶点捕捉限域拾取', type: 'checkbox', value: state.settings.precision_tool_raycast_optimization },
                animation_proxy_enabled: { label: '动画模式：代理跟随骨骼', type: 'checkbox', value: state.settings.animation_proxy_enabled },
                include_hidden_cubes: { label: '包含隐藏 Cube', type: 'checkbox', value: state.settings.include_hidden_cubes },
                async_pick_enabled: { label: '代理点击恢复原生 Cube', type: 'checkbox', value: state.settings.async_pick_enabled },
                patch_raycaster_skip_hidden: { label: 'Legacy：查看态 Raycaster Patch', type: 'checkbox', value: state.settings.patch_raycaster_skip_hidden },
                patch_cube_highlight: { label: 'Legacy：查看态高亮 Patch', type: 'checkbox', value: state.settings.patch_cube_highlight },
                aggressive_suppress_cube_highlights: { label: '激进：阻止 updateCubeHighlights', type: 'checkbox', value: state.settings.aggressive_suppress_cube_highlights },
                suppress_hover_mousemove: { label: 'Legacy：查看态 Hover 拦截', type: 'checkbox', value: state.settings.suppress_hover_mousemove },
                navigation_lod: { label: 'Legacy：查看态导航 LOD', type: 'checkbox', value: state.settings.navigation_lod },
                navigation_blank: { label: 'Legacy：导航时完全隐藏模型', type: 'checkbox', value: state.settings.navigation_blank },
                navigation_render_selected_only: { label: '查看态：导航只渲染当前预览', type: 'checkbox', value: state.settings.navigation_render_selected_only },
                defer_scene_scale_during_navigation: { label: '查看态：导航延后场景缩放同步', type: 'checkbox', value: state.settings.defer_scene_scale_during_navigation },
                hide_selection_helpers_during_navigation: { label: '查看态：导航隐藏选择辅助', type: 'checkbox', value: state.settings.hide_selection_helpers_during_navigation },
                hide_selected_cubes_during_navigation: { label: '查看态：导航隐藏选中真实 Cube', type: 'checkbox', value: state.settings.hide_selected_cubes_during_navigation },
                hide_restored_cubes_during_navigation: { label: '查看态：导航隐藏已恢复 Cube', type: 'checkbox', value: state.settings.hide_restored_cubes_during_navigation },
                hide_outliner_during_navigation: { label: '查看态：导航冻结大纲/集合', type: 'checkbox', value: state.settings.hide_outliner_during_navigation },
                hide_outliner_nodes_during_navigation: { label: '查看态：导航隐藏大纲节点', type: 'checkbox', value: state.settings.hide_outliner_nodes_during_navigation },
                outliner_nodes_restore_delay_ms: { label: '大纲节点恢复延迟(ms)', type: 'number', value: state.settings.outliner_nodes_restore_delay_ms, min: 0, max: 1000, step: 20 },
                hide_orbit_gizmo_during_navigation: { label: '查看态：导航隐藏 Orbit Gizmo', type: 'checkbox', value: state.settings.hide_orbit_gizmo_during_navigation },
                hide_preview_overlays_during_navigation: { label: '查看态：导航隐藏预览覆层', type: 'checkbox', value: state.settings.hide_preview_overlays_during_navigation },
                suspend_annotation_updates_during_navigation: { label: '查看态：导航暂停注解更新', type: 'checkbox', value: state.settings.suspend_annotation_updates_during_navigation },
                suspend_orbit_gizmo_updates_during_navigation: { label: '查看态：导航暂停 Orbit Gizmo 更新', type: 'checkbox', value: state.settings.suspend_orbit_gizmo_updates_during_navigation },
                defer_selection_ui_after_pick_ms: { label: '点击后延迟大纲刷新(ms)', type: 'number', value: state.settings.defer_selection_ui_after_pick_ms, min: 0, max: 1000, step: 20 },
                navigation_reduce_pixel_ratio: { label: '查看态：导航降低渲染分辨率', type: 'checkbox', value: state.settings.navigation_reduce_pixel_ratio },
                navigation_pixel_ratio_scale: { label: '查看态：导航分辨率倍率', type: 'number', value: state.settings.navigation_pixel_ratio_scale, min: 0.25, max: 1, step: 0.05 },
                fast_move_proxy_enabled: { label: '实验：快速代理移动', type: 'checkbox', value: state.settings.fast_move_proxy_enabled },

                log_debug: { label: '调试日志', type: 'checkbox', value: state.settings.log_debug }
            },
            onConfirm(form) {
                Object.assign(state.settings, form);
                resetDragAutofit();
                applyCompatibilitySafeSettings();
                if (state.enabled) {
                    syncRuntimeHooks();
                    optimizeModel(false);
                }
            }
        }).show();
    }
