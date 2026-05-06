    function registerEvents() {
        addListener('render_frame', handleRenderFrameForDragScheduler);
        addListener('finished_edit', scheduleRebuild);
        // 编辑结束（包括原生 rotate/resize 松手）后强制同步 chunk mesh，否则合并 mesh 不变。
        addListener('finished_edit', handleFinishedEditChunkSync);
        addListener('update_selection', () => scanCubeCollectionChanges(true));
        addListener('update_selection', refreshNativeVertexSnapSelection);
        addListener('undo', handleUndoRedo);
        addListener('redo', handleUndoRedo);
        addListener('change_texture', scheduleRebuild);
        addListener('update_texture', scheduleRebuild);
        addListener('update_selection', scheduleAutoRestoreSelectedGroup);
        addListener('select_project', () => {
            if (state.enabled) restoreModel(true);
        });
        const handleModeChange = () => {
            if (!state.enabled) return;
            if (isNativePrecisionToolSelected()) return;
            animation_proxy_mode_timer = cancelTimer(animation_proxy_mode_timer);
            animation_proxy_mode_timer = setTimeout(() => {
                animation_proxy_mode_timer = null;
                if (state.enabled && (isPaintModeActive() || paint_mode_native_bypass_active)) syncRuntimeHooks();
                else if (state.enabled) optimizeModel(true);
                else syncRuntimeHooks();
            }, 0);
        };
        addListener('select_mode', handleModeChange);
        addListener('unselect_mode', handleModeChange);
    }

    Plugin.register(PLUGIN_ID, {
        title: 'Multi Cube Mesh Optimizer',
        author: 'AI Assistant',
        description: '将多 Cube 模型按 Group Chunk 合并为 three.js Mesh 进行预览优化。',
        icon: 'view_in_ar',
        version: VERSION,
        variant: 'both',
        min_version: '4.0.0',
        onload() {
            registerUI();
            registerEvents();
            quick('Multi Cube Mesh Optimizer v' + VERSION + ' 已加载');
        },
        onunload() {
            restoreModel(true);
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
            uninstallHighlightErrorSuppressor();
            uninstallCubeHighlightPatch();
            uninstallRaycasterPatch();
            uninstallAnimationRaycastPatch();
            uninstallPrecisionToolRaycastPatch();
            uninstallAsyncPickClickHandler();
            disposeLightweightHoverHighlight();
            disposeMCMOVertexSnapPoints();
            disposeFastMoveSharedResources();
            if (empty_geometry) empty_geometry.dispose();
            empty_geometry = null;
            removeListeners();
            unregisterUI();
            quick('Multi Cube Mesh Optimizer 已卸载');
        }
    });

})();
