    function scheduleSmoothEditUIFlush(delay) {
        clearTimeout(smooth_edit_ui_flush_timer);
        smooth_edit_ui_flush_timer = setTimeout(() => {
            smooth_edit_ui_flush_timer = null;
            if (shouldSuspendSmoothEditUIUpdates()) {
                if (!shouldHideSmoothUVPanelNow()) restoreSmoothUVPanelAfterSuppress();
                scheduleSmoothEditUIFlush(Math.max(80, Number(state.settings.defer_selection_ui_after_pick_ms) || 120));
                return;
            }
            if (!state.enabled) return;
            restoreSmoothUVPanelAfterSuppress();
            const prevSuppressUntil = smooth_uv_suppress_until;
            smooth_uv_suppress_until = 0;
            safe(() => typeof UVEditor !== 'undefined' && UVEditor.loadData && UVEditor.loadData());
            smooth_uv_suppress_until = prevSuppressUntil && nowMs() < prevSuppressUntil ? prevSuppressUntil : 0;
            scheduleOutlinerUpdate(state.settings.defer_selection_ui_after_pick_ms);
            scheduleViewUpdate();
        }, Math.max(0, Number(delay) || 0));
    }

    function shouldSuspendSmoothEditUIUpdates() {
        if (isNativePrecisionToolSelected()) return false;
        const now = nowMs();
        const deferPickUV = !!(state.settings.defer_uv_panel_after_pick && now < direct_pick_selection_suppress_until);
        const deferInteractiveUV = !!(state.settings.suspend_uv_panel_during_smooth_edit
            && (navigation_drag_active
                || edit_transform_active
                || native_edit_transform_active
                || isNativeTransformInteractionActive()
                || now < smooth_uv_suppress_until));
        const result = !!(state.enabled
            && state.edit_mode
            && isSmoothEditOperationMode()
            && (deferPickUV || deferInteractiveUV));
        if (!result) restoreSmoothUVPanelAfterSuppress();
        return result;
    }

    function shouldHideSmoothUVPanelNow() {
        if (!state.enabled || !state.edit_mode || !isSmoothEditOperationMode() || !state.settings.suspend_uv_panel_during_smooth_edit) return false;
        if (isNativePrecisionToolSelected()) return false;
        return !!(navigation_drag_active
            || edit_transform_active
            || native_edit_transform_active
            || isNativeTransformInteractionActive());
    }

    function extendSmoothUVSuppressWindow(duration) {
        if (!state.enabled || !state.edit_mode || !isSmoothEditOperationMode() || !state.settings.suspend_uv_panel_during_smooth_edit) return;
        const now = nowMs();
        smooth_uv_suppress_until = Math.max(smooth_uv_suppress_until || 0, now + Math.max(0, Number(duration) || 0));
        if (smooth_edit_ui_patch) smooth_edit_ui_patch.dirty = true;
        if (shouldHideSmoothUVPanelNow()) hideSmoothUVPanelDuringSuppress();
        else restoreSmoothUVPanelAfterSuppress();
    }

    function getSmoothUVPanelNodes() {
        const nodes = [];
        safe(() => {
            if (typeof Panels !== 'undefined' && Panels && Panels.uv && Panels.uv.node) nodes.push(Panels.uv.node);
            if (typeof UVEditor !== 'undefined' && UVEditor.panel && UVEditor.panel.node) nodes.push(UVEditor.panel.node);
            if (typeof document !== 'undefined') {
                ['#panel_uv', '#uv_panel', '[data-panel="uv"]', '.panel#uv', '.panel.uv'].forEach(selector => {
                    document.querySelectorAll(selector).forEach(node => nodes.push(node));
                });
            }
        });
        return Array.from(new Set(nodes)).filter(node => node && node.style);
    }

    function hideSmoothUVPanelDuringSuppress() {
        // 不再隐藏 UV 面板本身。之前用 content-visibility/visibility 冻结 UV 视图，
        // 在选择 cube 或工具切换时可能无法恢复，导致 UV 区域持续不可见。
        restoreSmoothUVPanelAfterSuppress();
    }

    function restoreSmoothUVPanelAfterSuppress() {
        if (!smooth_uv_hidden_nodes.length) return;
        smooth_uv_hidden_nodes.forEach(item => safe(() => {
            if (!item || !item.node || !item.node.style) return;
            item.node.style.contentVisibility = item.contentVisibility;
            item.node.style.contain = item.contain;
            item.node.style.containIntrinsicSize = item.containIntrinsicSize;
            item.node.style.visibility = item.visibility;
            item.node.style.pointerEvents = item.pointerEvents;
            item.node.style.overflow = item.overflow;
        }));
        smooth_uv_hidden_nodes = [];
    }

    function addSmoothEditUIPatchItem(obj, key, label) {
        const patch = smooth_edit_ui_patch;
        if (!patch || !obj || typeof obj[key] !== 'function') return;
        if (patch.items.some(item => item.obj === obj && item.key === key)) return;
        const original = obj[key];
        obj[key] = function() {
            if (shouldSuspendSmoothEditUIUpdates()) {
                patch.dirty = true;
                scheduleSmoothEditUIFlush(state.settings.defer_selection_ui_after_pick_ms);
                return this;
            }
            return original.apply(this, arguments);
        };
        patch.items.push({ obj, key, original, label });
    }

    function ensureSmoothEditVuePatch() {
        if (!smooth_edit_ui_patch) return;
        safe(() => {
            if (typeof UVEditor === 'undefined' || !UVEditor.vue) return;
            addSmoothEditUIPatchItem(UVEditor.vue, '$forceUpdate', 'UVEditor.vue.$forceUpdate');
            addSmoothEditUIPatchItem(UVEditor.vue, 'updateTexture', 'UVEditor.vue.updateTexture');
            addSmoothEditUIPatchItem(UVEditor.vue, '_render', 'UVEditor.vue._render');
            addSmoothEditUIPatchItem(UVEditor.vue, '_update', 'UVEditor.vue._update');
        });
    }

    function shouldDeferUpdateSelectionNow() {
        if (!state.enabled || !isSmoothEditOperationMode()) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (navigation_drag_active) return true;
        if ((edit_transform_active || native_edit_transform_active) && native_edit_transform_moved) return true;
        const now = nowMs();
        return now < transform_gizmo_hover_suppress_until;
    }

    function shouldDeferInterfaceUpdateNow() {
        if (!state.enabled || !isSmoothEditOperationMode()) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (navigation_drag_active || navigation_pointer_down || edit_transform_active || native_edit_transform_active || isNativeTransformInteractionActive()) return true;
        const now = nowMs();
        return now < direct_pick_selection_suppress_until;
    }

    function isTransformGizmoHoverOnlyChange(event) {
        if (!state.enabled || !isSmoothEditOperationMode() || !state.settings.suppress_transform_gizmo_hover_selection) return false;
        if (!event || event.type !== 'change') return false;
        return safe(() => {
            if (typeof Transformer === 'undefined' || !Transformer) return false;
            if (Transformer.dragging || native_edit_transform_active || edit_transform_active || fast_move_active) return false;
            return !!Transformer.hoverAxis && Transformer.axis === Transformer.hoverAxis;
        }, false);
    }

    function preparePreviewForNativeTransformGuard(preview, event) {
        safe(() => {
            if (!preview) return;
            if (typeof Preview !== 'undefined') Preview.selected = preview;
            if (typeof preview.occupyTransformer === 'function') preview.occupyTransformer(event);
        });
    }

    function isNativeTransformGizmoPointerDown(event, preview) {
        if (!event || (event.type !== 'pointerdown' && event.type !== 'mousedown')) return false;
        if (event.button !== undefined && Number(event.button || 0) !== 0) return false;
        if (event.__mcmo_synthetic || event.mcmo_synthetic) return false;
        preparePreviewForNativeTransformGuard(preview, event);
        return isPointerOnTransformGizmo(event, true);
    }

    function shouldGuardNativeTransformPreviewClick(event, preview) {
        if (!state.enabled || !isCubeEditContextActive() || !isSmoothEditOperationMode()) return false;
        if (isNativePrecisionToolSelected()) return false;
        return isNativeTransformGizmoPointerDown(event, preview);
    }

    function shouldGuardNativeTransformStartSelRect(event, preview) {
        if (!state.enabled || !isCubeEditContextActive()) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (isNativeTransformDragStateActive()) return true;
        return isNativeTransformGizmoPointerDown(event, preview);
    }

    function installTransformGizmoAreaSelectGuardPatch() {
        if (transform_gizmo_area_select_guard_patch || typeof Preview === 'undefined' || !Preview.prototype) return;
        if (typeof Preview.prototype.click !== 'function' || typeof Preview.prototype.startSelRect !== 'function') return;
        const clickOriginal = Preview.prototype.click;
        const startSelRectOriginal = Preview.prototype.startSelRect;
        Preview.prototype.click = function(event) {
            if (shouldGuardNativeTransformPreviewClick(event, this)) {
                return this;
            }
            return clickOriginal.apply(this, arguments);
        };
        Preview.prototype.startSelRect = function(event) {
            if (shouldGuardNativeTransformStartSelRect(event, this)) {
                return this;
            }
            return startSelRectOriginal.apply(this, arguments);
        };
        transform_gizmo_area_select_guard_patch = { clickOriginal, startSelRectOriginal };
    }

    function uninstallTransformGizmoAreaSelectGuardPatch() {
        if (!transform_gizmo_area_select_guard_patch) return;
        safe(() => {
            if (typeof Preview !== 'undefined' && Preview.prototype) {
                Preview.prototype.click = transform_gizmo_area_select_guard_patch.clickOriginal;
                Preview.prototype.startSelRect = transform_gizmo_area_select_guard_patch.startSelRectOriginal;
            }
        });
        transform_gizmo_area_select_guard_patch = null;
    }

    function installTransformGizmoHoverPatch() {
        if (transform_gizmo_hover_patch || typeof Transformer === 'undefined' || !Transformer || typeof Transformer.dispatchEvent !== 'function') return;
        const original = Transformer.dispatchEvent;
        Transformer.dispatchEvent = function(event) {
            if (isTransformGizmoHoverOnlyChange(event)) {
                transform_gizmo_hover_suppress_until = nowMs() + Math.max(80, Number(state.settings.defer_update_selection_after_pick_ms) || 140);
                scheduleDeferredInterfaceUpdate('updateConditions', null, state.settings.defer_interface_updates_during_smooth_edit_ms);
                return;
            }
            return original.apply(this, arguments);
        };
        transform_gizmo_hover_patch = { original };
    }

    function uninstallTransformGizmoHoverPatch() {
        if (!transform_gizmo_hover_patch) return;
        safe(() => { if (typeof Transformer !== 'undefined' && Transformer) Transformer.dispatchEvent = transform_gizmo_hover_patch.original; });
        transform_gizmo_hover_patch = null;
        transform_gizmo_hover_suppress_until = 0;
    }

    function shouldMuteTransformGizmoDragHoverEvent(event) {
        if (!state.enabled || !isCubeEditContextActive() || !isSmoothEditOperationMode()) return false;
        if (isNativePrecisionToolSelected()) return false;
        if (!event || event.type !== 'mousemove') return false;
        if (event.__mcmo_synthetic || event.mcmo_synthetic) return false;
        if (Number(event.buttons || 0) === 0) return false;
        return !!(edit_transform_active || native_edit_transform_active || safe(() => typeof Transformer !== 'undefined' && Transformer && Transformer.dragging, false));
    }

    function shouldUseCachedTransformGizmoRect() {
        return !!(state.enabled
            && isCubeEditContextActive()
            && isSmoothEditOperationMode()
            && !isNativePrecisionToolSelected()
            && (edit_transform_active || native_edit_transform_active || safe(() => typeof Transformer !== 'undefined' && Transformer && Transformer.dragging, false)));
    }

    function captureTransformGizmoRectCache(event) {
        if (!event || !isPreviewCanvasEvent(event) || typeof event.target.getBoundingClientRect !== 'function') return;
        transform_gizmo_rect_cache = safe(() => event.target.getBoundingClientRect(), null);
    }

    function muteTransformGizmoDragHoverEvent(event) {
        if (!shouldMuteTransformGizmoDragHoverEvent(event)) return;
        if (event.__mcmo_transform_hover_button_muted) return;
        const originalButton = event.button;
        try {
            Object.defineProperty(event, '__mcmo_transform_hover_button_muted', { value: true, configurable: true });
            Object.defineProperty(event, '__mcmo_transform_hover_button_original', { value: originalButton, configurable: true });
            Object.defineProperty(event, 'button', {
                configurable: true,
                get() { return 1; }
            });
        } catch (err) {}
    }

    function restoreTransformGizmoDragHoverEvent(event) {
        if (!event || !event.__mcmo_transform_hover_button_muted) return;
        const originalButton = event.__mcmo_transform_hover_button_original;
        try {
            Object.defineProperty(event, 'button', {
                configurable: true,
                get() { return originalButton; }
            });
        } catch (err) {}
    }

    function installTransformGizmoDragHoverMutePatch() {
        if (transform_gizmo_drag_hover_mute_active || typeof document === 'undefined') return;
        const capture = event => muteTransformGizmoDragHoverEvent(event);
        const bubble = event => restoreTransformGizmoDragHoverEvent(event);
        const targets = getPreviewCanvases().filter(Boolean);
        ['mousemove'].forEach(type => {
            targets.forEach(target => safe(() => {
                target.addEventListener(type, capture, { capture: true, passive: true });
                target.addEventListener(type, bubble, false);
                transform_gizmo_drag_hover_mute_cleanups.push(() => target.removeEventListener(type, capture, { capture: true, passive: true }));
                transform_gizmo_drag_hover_mute_cleanups.push(() => target.removeEventListener(type, bubble, false));
            }));
        });
        transform_gizmo_drag_hover_mute_active = true;
    }

    function uninstallTransformGizmoDragHoverMutePatch() {
        transform_gizmo_drag_hover_mute_cleanups.forEach(fn => safe(fn));
        transform_gizmo_drag_hover_mute_cleanups = [];
        transform_gizmo_drag_hover_mute_active = false;
    }

    function installTransformGizmoRectCachePatch() {
        if (transform_gizmo_rect_cache_patch || typeof Element === 'undefined' || !Element.prototype) return;
        const original = Element.prototype.getBoundingClientRect;
        if (typeof original !== 'function') return;
        Element.prototype.getBoundingClientRect = function() {
            if (transform_gizmo_rect_cache && shouldUseCachedTransformGizmoRect() && isPreviewCanvasEvent({ target: this })) {
                return transform_gizmo_rect_cache;
            }
            return original.apply(this, arguments);
        };
        transform_gizmo_rect_cache_patch = { original };
    }

    function uninstallTransformGizmoRectCachePatch() {
        if (!transform_gizmo_rect_cache_patch) return;
        safe(() => { if (typeof Element !== 'undefined' && Element.prototype) Element.prototype.getBoundingClientRect = transform_gizmo_rect_cache_patch.original; });
        transform_gizmo_rect_cache_patch = null;
        transform_gizmo_rect_cache = null;
    }

    function scheduleDeferredInterfaceUpdate(kind, args, delay) {
        if (!deferred_interface_flags) deferred_interface_flags = { updateInterface: false, resizeWindow: false, updateConditions: false, menuBarUpdate: false, args: null };
        if (kind) deferred_interface_flags[kind] = true;
        if (args) deferred_interface_flags.args = args;
        clearTimeout(deferred_interface_timer);
        deferred_interface_timer = setTimeout(() => {
            deferred_interface_timer = null;
            if (!smooth_interface_patch) return;
            if (!state.enabled || navigation_drag_active || edit_transform_active || native_edit_transform_active) {
                scheduleDeferredInterfaceUpdate(null, null, Math.max(80, Number(state.settings.defer_interface_updates_during_smooth_edit_ms) || 180));
                return;
            }
            const flags = deferred_interface_flags || {};
            deferred_interface_flags = null;
            safe(() => {
                if (flags.updateInterface && smooth_interface_patch.updateInterfaceOriginal) {
                    smooth_interface_patch.updateInterfaceOriginal.apply(window, flags.args || []);
                    return;
                }
                if (flags.updateConditions && smooth_interface_patch.barsUpdateConditionsOriginal) {
                    smooth_interface_patch.barsUpdateConditionsOriginal.apply(BARS, []);
                }
                if (flags.menuBarUpdate && smooth_interface_patch.menuBarUpdateOriginal) {
                    smooth_interface_patch.menuBarUpdateOriginal.apply(MenuBar, []);
                }
                if (flags.resizeWindow && smooth_interface_patch.resizeWindowOriginal) {
                    smooth_interface_patch.resizeWindowOriginal.apply(window, flags.args || []);
                }
            });
        }, Math.max(0, Number(delay) || 0));
    }

    function installSmoothInterfacePatch() {
        if (smooth_interface_patch || typeof window === 'undefined') return;
        const patch = {
            updateInterfaceOriginal: typeof window.updateInterface === 'function' ? window.updateInterface : null,
            resizeWindowOriginal: typeof window.resizeWindow === 'function' ? window.resizeWindow : null,
            barsUpdateConditionsOriginal: safe(() => typeof BARS !== 'undefined' && BARS.updateConditions, null),
            menuBarUpdateOriginal: safe(() => typeof MenuBar !== 'undefined' && MenuBar.update, null)
        };
        if (patch.updateInterfaceOriginal) {
            window.updateInterface = function() {
                if (shouldDeferInterfaceUpdateNow()) {
                    scheduleDeferredInterfaceUpdate('updateInterface', Array.from(arguments), state.settings.defer_interface_updates_during_smooth_edit_ms);
                    return;
                }
                return patch.updateInterfaceOriginal.apply(this, arguments);
            };
        }
        if (patch.resizeWindowOriginal) {
            window.resizeWindow = function() {
                if (shouldDeferInterfaceUpdateNow()) {
                    scheduleDeferredInterfaceUpdate('resizeWindow', Array.from(arguments), state.settings.defer_interface_updates_during_smooth_edit_ms);
                    return;
                }
                return patch.resizeWindowOriginal.apply(this, arguments);
            };
        }
        if (patch.barsUpdateConditionsOriginal) {
            safe(() => {
                BARS.updateConditions = function() {
                    if (shouldDeferInterfaceUpdateNow() || suppress_update_selection_highlights) {
                        scheduleDeferredInterfaceUpdate('updateConditions', null, state.settings.defer_interface_updates_during_smooth_edit_ms);
                        return;
                    }
                    return patch.barsUpdateConditionsOriginal.apply(this, arguments);
                };
            });
        }
        if (patch.menuBarUpdateOriginal) {
            safe(() => {
                MenuBar.update = function() {
                    if (shouldDeferInterfaceUpdateNow() || suppress_update_selection_highlights) {
                        scheduleDeferredInterfaceUpdate('menuBarUpdate', null, state.settings.defer_interface_updates_during_smooth_edit_ms);
                        return;
                    }
                    return patch.menuBarUpdateOriginal.apply(this, arguments);
                };
            });
        }
        smooth_interface_patch = patch;
    }

    function uninstallSmoothInterfacePatch() {
        if (!smooth_interface_patch) return;
        safe(() => { if (smooth_interface_patch.updateInterfaceOriginal) window.updateInterface = smooth_interface_patch.updateInterfaceOriginal; });
        safe(() => { if (smooth_interface_patch.resizeWindowOriginal) window.resizeWindow = smooth_interface_patch.resizeWindowOriginal; });
        safe(() => { if (typeof BARS !== 'undefined' && smooth_interface_patch.barsUpdateConditionsOriginal) BARS.updateConditions = smooth_interface_patch.barsUpdateConditionsOriginal; });
        safe(() => { if (typeof MenuBar !== 'undefined' && smooth_interface_patch.menuBarUpdateOriginal) MenuBar.update = smooth_interface_patch.menuBarUpdateOriginal; });
        smooth_interface_patch = null;
        clearTimeout(deferred_interface_timer);
        deferred_interface_timer = null;
        deferred_interface_flags = null;
    }

    function callOriginalUpdateSelection(options) {
        if (!smooth_update_selection_patch || !smooth_update_selection_patch.original) return;
        suppress_update_selection_highlights = true;
        try {
            const result = smooth_update_selection_patch.original.call(window, options || {});
            scheduleViewUpdate();
            return result;
        } finally {
            suppress_update_selection_highlights = false;
            if (state.enabled && isSmoothEditOperationMode() && !isNativePrecisionToolSelected()) {
                scheduleDeferredInterfaceUpdate('updateConditions', null, state.settings.defer_interface_updates_during_smooth_edit_ms);
            }
        }
    }

    function scheduleDeferredUpdateSelection(options, delay) {
        deferred_update_selection_options = Object.assign({}, deferred_update_selection_options || {}, options || {});
        clearTimeout(deferred_update_selection_timer);
        deferred_update_selection_timer = setTimeout(() => {
            deferred_update_selection_timer = null;
            if (!smooth_update_selection_patch || !smooth_update_selection_patch.original) return;
            if (!state.enabled || shouldDeferUpdateSelectionNow()) {
                scheduleDeferredUpdateSelection(deferred_update_selection_options, Math.max(80, Number(state.settings.defer_update_selection_after_pick_ms) || 140));
                return;
            }
            const opts = deferred_update_selection_options || {};
            deferred_update_selection_options = null;
            safe(() => callOriginalUpdateSelection(opts));
        }, Math.max(0, Number(delay) || 0));
    }

    function installSmoothUpdateSelectionPatch() {
        if (smooth_update_selection_patch || typeof window === 'undefined' || typeof window.updateSelection !== 'function') return;
        const original = window.updateSelection;
        const canvasOriginal = safe(() => typeof Canvas !== 'undefined' && Canvas.updateSelection, null);
        const highlightOriginal = typeof window.updateCubeHighlights === 'function' ? window.updateCubeHighlights : null;
        window.updateSelection = function(options) {
            if (shouldDeferUpdateSelectionNow()) {
                scheduleDeferredUpdateSelection(options, state.settings.defer_update_selection_after_pick_ms);
                return;
            }
            if (state.enabled && isSmoothEditOperationMode()) return callOriginalUpdateSelection(options);
            return original.apply(this, arguments);
        };
        if (canvasOriginal && typeof canvasOriginal === 'function') {
            safe(() => {
                Canvas.updateSelection = function(options) {
                    if (shouldDeferUpdateSelectionNow()) {
                        scheduleDeferredUpdateSelection(options, state.settings.defer_update_selection_after_pick_ms);
                        return;
                    }
                    if (state.enabled && isSmoothEditOperationMode()) return callOriginalUpdateSelection(options);
                    return canvasOriginal.apply(this, arguments);
                };
            });
        }
        if (highlightOriginal) {
            window.updateCubeHighlights = function() {
                if (state.enabled && isSmoothEditOperationMode() && (suppress_update_selection_highlights || shouldDeferUpdateSelectionNow())) {
                    return;
                }
                return highlightOriginal.apply(this, arguments);
            };
        }
        smooth_update_selection_patch = { original, canvasOriginal, highlightOriginal };
    }

    function uninstallSmoothUpdateSelectionPatch() {
        if (!smooth_update_selection_patch) return;
        safe(() => { if (typeof window !== 'undefined') window.updateSelection = smooth_update_selection_patch.original; });
        safe(() => { if (typeof Canvas !== 'undefined' && smooth_update_selection_patch.canvasOriginal) Canvas.updateSelection = smooth_update_selection_patch.canvasOriginal; });
        safe(() => { if (typeof window !== 'undefined' && smooth_update_selection_patch.highlightOriginal) window.updateCubeHighlights = smooth_update_selection_patch.highlightOriginal; });
        smooth_update_selection_patch = null;
        suppress_update_selection_highlights = false;
        clearTimeout(deferred_update_selection_timer);
        deferred_update_selection_timer = null;
        deferred_update_selection_options = null;
    }

    function installSmoothEditUIPatch() {
        if (smooth_edit_ui_patch) return;
        const patch = { items: [], dirty: false };
        function wrap(obj, key, label) {
            if (!obj || typeof obj[key] !== 'function') return;
            const original = obj[key];
            obj[key] = function() {
                ensureSmoothEditVuePatch();
                if (shouldSuspendSmoothEditUIUpdates()) {
                    patch.dirty = true;
                    scheduleSmoothEditUIFlush(state.settings.defer_selection_ui_after_pick_ms);
                    return this;
                }
                return original.apply(this, arguments);
            };
            patch.items.push({ obj, key, original, label });
        }
        safe(() => {
            if (typeof UVEditor !== 'undefined') {
                wrap(UVEditor, 'loadData', 'UVEditor.loadData');
                wrap(UVEditor, 'displayTools', 'UVEditor.displayTools');
                wrap(UVEditor, 'updateUVNavigator', 'UVEditor.updateUVNavigator');
            }
        });
        safe(() => {
            if (typeof UVEditor !== 'undefined' && UVEditor.vue && typeof UVEditor.vue.$forceUpdate === 'function') {
                wrap(UVEditor.vue, '$forceUpdate', 'UVEditor.vue.$forceUpdate');
                wrap(UVEditor.vue, 'updateTexture', 'UVEditor.vue.updateTexture');
            }
        });
        smooth_edit_ui_patch = patch;
        ensureSmoothEditVuePatch();
    }

    function uninstallSmoothEditUIPatch() {
        if (!smooth_edit_ui_patch) return;
        smooth_edit_ui_patch.items.forEach(item => safe(() => { item.obj[item.key] = item.original; }));
        smooth_edit_ui_patch = null;
        clearTimeout(smooth_edit_ui_flush_timer);
        smooth_edit_ui_flush_timer = null;
        smooth_uv_suppress_until = 0;
        restoreSmoothUVPanelAfterSuppress();
    }

    function installUVSelectionContextPatch() {
        if (uv_selection_context_patch || typeof UVEditor === 'undefined' || !UVEditor || typeof UVEditor.updateFaceSelection !== 'function') return;
        const original = UVEditor.updateFaceSelection;
        UVEditor.updateFaceSelection = function() {
            return original.apply(this, arguments);
        };
        uv_selection_context_patch = { original };
    }

    function uninstallUVSelectionContextPatch() {
        if (!uv_selection_context_patch) return;
        safe(() => { if (typeof UVEditor !== 'undefined' && UVEditor && uv_selection_context_patch.original) UVEditor.updateFaceSelection = uv_selection_context_patch.original; });
        uv_selection_context_patch = null;
        mcmo_uv_selection_context_until = 0;
    }

    function updateFastMoveView() {
        const mode = state.settings.fast_move_render_mode || 'selected';
        if (mode === 'none') return;
        safe(() => {
            if (mode === 'selected' && typeof Preview !== 'undefined' && Preview.selected && Preview.selected.render) {
                Preview.selected.render();
                return;
            }
            updateView();
        });
    }

    function getPreviewRenderer() {
        if (typeof Preview !== 'undefined') {
            const candidates = [];
            if (Preview.selected) candidates.push(Preview.selected);
            if (Preview.all) Preview.all.forEach(p => candidates.push(p));
            for (const p of candidates) {
                const r = p && (p.renderer || p.webgl_renderer || p.canvas_renderer);
                if (r && r.compile) return r;
            }
        }
        if (typeof Canvas !== 'undefined') {
            const r = Canvas.renderer || Canvas.preview_renderer;
            if (r && r.compile) return r;
        }
        return null;
    }

    function getPreviewCamera() {
        if (typeof Preview !== 'undefined') {
            if (Preview.selected && Preview.selected.camera) return Preview.selected.camera;
            if (Preview.all) {
                const p = Preview.all.find(p => p && p.camera);
                if (p) return p.camera;
            }
        }
        if (typeof Canvas !== 'undefined' && Canvas.camera) return Canvas.camera;
        return null;
    }

    function stopPreviewControlMovement() {
        // Blockbench 的 Preview controls 不是标准 OrbitControls，但实测有 stopMovement()。
        // 代理点击选中 cube 后，controls.hasMoved 可能残留为 true，导致松开鼠标后仅移动鼠标也继续转视角；
        // 手动调用 stopMovement() 与用户在 Console 中验证的行为一致，不影响 Undo/编辑数据。
        safe(() => {
            const controls = (typeof Canvas !== 'undefined' && Canvas.controls)
                || (typeof Preview !== 'undefined' && Preview.selected && Preview.selected.controls)
                || null;
            if (controls && typeof controls.stopMovement === 'function') controls.stopMovement();
        });
    }

    function prewarmOptimizedMeshes() {
        if (!state.settings.prewarm_after_optimize) return;
        if (navigation_drag_active) {
            // 导航拖动期间不要重建，避免卡顿
            return;
        }
        const scene = getPreviewScene();
        const camera = getPreviewCamera();
        const renderer = getPreviewRenderer();
        safe(() => {
            if (renderer && scene && camera && renderer.compile) renderer.compile(scene, camera);
        });
        let frames = Math.max(1, Number(state.settings.prewarm_frames) || 4);
        function step() {
            updateView();
            frames--;
            if (frames > 0) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
    }

    function schedulePostBlockHoverRefresh(delay) {
        if (!state.enabled || !state.settings.lightweight_hover_highlight || !state.settings.async_pick_enabled) return;
        if (!last_pointer_event) return;
        if (mcmo_hover_highlight_refresh_timer) clearTimeout(mcmo_hover_highlight_refresh_timer);
        mcmo_hover_highlight_refresh_timer = setTimeout(() => {
            mcmo_hover_highlight_refresh_timer = null;
            if (!state.enabled || !last_pointer_event) return;
            // 这是“堵塞结束后不移动鼠标也要恢复 box”的兜底路径。
            // setTimeout 会被同步堵塞自然延后；堵塞一结束就用最后一次鼠标位置重算/重画 hover。
            updateLightweightHoverHighlightNow(last_pointer_event, true);
        }, Math.max(0, Number(delay) || 0));
    }

    function setHoverRecoveryWindow(duration) {
        const now = nowMs();
        const ms = Math.max(0, Number(duration !== undefined ? duration : state.settings.hover_recovery_ms) || 0);
        hover_recovery_until = Math.max(hover_recovery_until || 0, now + ms);
        schedulePostBlockHoverRefresh(0);
    }

    function setHoverRebuildGraceWindow(duration) {
        const now = nowMs();
        const ms = Math.max(0, Number(duration !== undefined ? duration : state.settings.hover_rebuild_grace_ms) || 0);
        hover_rebuild_pending_until = Math.max(hover_rebuild_pending_until || 0, now + ms);
        schedulePostBlockHoverRefresh(0);
    }

    function isHoverRecoveryActive() {
        const now = nowMs();
        return now < Math.max(hover_recovery_until || 0, hover_rebuild_pending_until || 0);
    }

    function getHoverMoveReuseThreshold() {
        return Math.max(4, Number(state.settings.hover_reuse_move_threshold) || 18);
    }

    function canReuseLastHover(event) {
        if (!event || !last_hover_pick || !last_hover_pick.cube) return false;
        const dx = Number(event.clientX || 0) - Number(last_hover_pick.x || 0);
        const dy = Number(event.clientY || 0) - Number(last_hover_pick.y || 0);
        const threshold = getHoverMoveReuseThreshold();
        return (dx * dx + dy * dy) <= threshold * threshold;
    }

    function rememberHoverPick(cube, event) {
        if (!event) return;
        last_hover_pick = {
            cube: cube || null,
            x: Number(event.clientX || 0),
            y: Number(event.clientY || 0),
            time: nowMs()
        };
    }

    function noteAsyncPickIndexMutating() {
        last_async_pick_index = async_pick_index && async_pick_index.length ? async_pick_index.slice() : last_async_pick_index;
        setHoverRebuildGraceWindow();
    }

    function getRootSceneFromObject(obj) {
        let current = obj;
        while (current && current.parent) current = current.parent;
        return current && current.isScene ? current : null;
    }

    function getPreviewScene() {
        if (typeof Preview !== 'undefined') {
            if (Preview.selected && Preview.selected.scene) return Preview.selected.scene;
            if (Preview.scene) return Preview.scene;
        }
        if (typeof Canvas !== 'undefined' && Canvas.scene) return Canvas.scene;
        if (typeof Cube !== 'undefined' && Cube.all) {
            const cube = Cube.all.find(c => c && c.mesh);
            if (cube) return getRootSceneFromObject(cube.mesh);
        }
        return null;
    }

    function collectCubes() {
        if (typeof Cube === 'undefined' || !Cube.all) return [];
        return Cube.all.filter(cube => {
            if (!cube || !cube.mesh || !cube.mesh.geometry) return false;
            if (!state.settings.include_hidden_cubes && cube.visibility === false) return false;
            return true;
        });
    }

    function getCubeCollectionSignature() {
        return safe(() => {
            if (typeof Cube === 'undefined' || !Array.isArray(Cube.all)) return '';
            const cubes = Cube.all;
            const len = cubes.length;
            if (len === 0) return '0';
            let hash = len;
            for (let i = 0; i < len; i++) {
                const c = cubes[i];
                const id = c && (c.uuid || c.name || '') || '';
                for (let j = 0, jl = id.length; j < jl; j++) {
                    hash = ((hash << 5) - hash + id.charCodeAt(j)) | 0;
                }
            }
            return len + ':' + hash;
        }, '');
    }

    function scheduleCubeCollectionSync(reason) {
        if (!state.enabled || mcmo_native_precision_bypass_active || navigation_drag_active) return;
        clearTimeout(mcmo_cube_collection_sync_timer);
        mcmo_cube_collection_sync_timer = setTimeout(() => {
            mcmo_cube_collection_sync_timer = null;
            if (!state.enabled || mcmo_native_precision_bypass_active || navigation_drag_active) return;
            const signature = getCubeCollectionSignature();
            if (signature === mcmo_cube_collection_signature) return;
            mcmo_cube_collection_signature = signature;
            optimizeModel(true);
            scheduleAsyncPickIndexRebuild(isSmoothEditOperationMode() ? state.settings.defer_pick_index_after_edit_ms : 120);
        }, Math.max(120, Number(state.settings.rebuild_debounce) || 300));
    }

    function scanCubeCollectionChanges(force) {
        if (!state.enabled || mcmo_native_precision_bypass_active || navigation_drag_active || paint_mode_native_bypass_active) return;
        if (!force && (fast_move_active || edit_transform_active || native_edit_transform_active || isNativeTransformDragStateActive())) return;
        const now = nowMs();
        if (!force && now - mcmo_cube_collection_scan_time < 500) return;
        mcmo_cube_collection_scan_time = now;
        const signature = getCubeCollectionSignature();
        if (!mcmo_cube_collection_signature) {
            mcmo_cube_collection_signature = signature;
            return;
        }
        if (signature !== mcmo_cube_collection_signature) scheduleCubeCollectionSync('scan');
    }

    function getCubeGroup(cube) {
        let parent = cube && cube.parent;
        if (typeof Group !== 'undefined' && parent instanceof Group) return parent;
        if (parent && parent.type === 'group') return parent;
        if (parent && parent.children) return parent;
        return null;
    }

    function getCubeAnimationParentObject(cube) {
        if (!shouldBuildAnimationProxyMode() || !cube || !cube.mesh) return null;
        const rs = render_state_map.get(cube);
        return cube.mesh.parent || (rs && rs.parent) || null;
    }

    function getAnimationParentChunkKey(parent) {
        if (!parent) return 'root';
        return parent.uuid || parent.name || parent.id || String(parent.__mcmo_anim_parent_id || (parent.__mcmo_anim_parent_id = Math.random()));
    }

    function getAnimationParentChunkName(parent) {
        if (!parent) return 'Root';
        const node = safe(() => typeof OutlinerNode !== 'undefined' && OutlinerNode.uuids && OutlinerNode.uuids[parent.name], null);
        return node && (node.name || node.uuid) || parent.name || parent.uuid || 'Bone';
    }

    function getChunkId(cube) {
        if (shouldBuildAnimationProxyMode()) return 'anim:' + getAnimationParentChunkKey(getCubeAnimationParentObject(cube));
        if (state.settings.chunk_mode === 'root') return 'root';
        if (state.settings.chunk_mode === 'material') return 'material:' + getMaterialKey(getOriginalMaterial(cube));
        const group = getCubeGroup(cube);
        if (group) return group.uuid || group.name || 'group';
        return 'root';
    }

    function getChunkName(cube) {
        if (shouldBuildAnimationProxyMode()) return 'Anim ' + getAnimationParentChunkName(getCubeAnimationParentObject(cube));
        if (state.settings.chunk_mode === 'root') return 'Root';
        if (state.settings.chunk_mode === 'material') return 'Material';
        const group = getCubeGroup(cube);
        if (group) return group.name || group.uuid || 'Group';
        return 'Root';
    }

    function createChunks(cubes) {
        const chunks = new Map();
        cubes.forEach(cube => {
            const id = getChunkId(cube);
            if (!chunks.has(id)) {
                const parent = getCubeAnimationParentObject(cube);
                chunks.set(id, {
                    id,
                    name: getChunkName(cube),
                    parent,
                    animation_proxy: !!parent,
                    cubes: [],
                    meshes: [],
                    dirty: false
                });
            }
            chunks.get(id).cubes.push(cube);
        });
        return chunks;
    }

    function getOriginalMaterial(cube) {
        const rs = render_state_map.get(cube);
        if (rs && rs.material !== undefined) return rs.material;
        return cube && cube.mesh ? cube.mesh.material : null;
    }

    function getMaterialKey(material) {
        if (!material) return 'null';
        return [
            material.uuid || 'mat',
            material.map && material.map.uuid || 'nomap',
            material.transparent ? 'transparent' : 'opaque',
            material.opacity,
            material.side,
            material.alphaTest
        ].join('|');
    }

    function ensureRenderState(cube, hide_mode) {
        if (!cube || !cube.mesh) return null;
        let rs = render_state_map.get(cube);
        if (!rs || rs.mesh !== cube.mesh) {
            rs = {
                mesh: cube.mesh,
                material: cube.mesh.material,
                visible: cube.mesh.visible,
                parent: cube.mesh.parent || null,
                index: cube.mesh.parent ? cube.mesh.parent.children.indexOf(cube.mesh) : -1,
                hide_mode,
                raycast: cube.mesh.raycast,
                geometry: cube.mesh.geometry,
                drawRange: cube.mesh.geometry && cube.mesh.geometry.drawRange ? {
                    start: cube.mesh.geometry.drawRange.start,
                    count: cube.mesh.geometry.drawRange.count
                } : null
            };
            render_state_map.set(cube, rs);
        }
        return rs;
    }

    function getEmptyGeometry() {
        const THREE = getTHREE();
        if (!THREE) return null;
        if (!empty_geometry) {
            empty_geometry = new THREE.BufferGeometry();
            empty_geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
            empty_geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0], 3));
            empty_geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0], 2));
            empty_geometry.setDrawRange(0, 0);
            empty_geometry.computeBoundingSphere();
            empty_geometry.userData = empty_geometry.userData || {};
            empty_geometry.userData.mcmo_empty = true;
        }
        return empty_geometry;
    }

    function protectDetachedMesh(mesh) {
        if (!mesh) return;
        mesh.visible = false;
        mesh.raycast = function() {};
        mesh.userData.mcmo_original_cube_detached = true;
        mesh.userData.ignore_raycast = true;
        mesh.userData.no_raycast = true;
    }

    function forceDetachCube(cube) {
        if (!cube || !cube.mesh) return false;
        const rs = ensureRenderState(cube, 'detach');
        if (!rs) return false;
        protectDetachedMesh(cube.mesh);
        if (cube.mesh.parent) {
            rs.parent = cube.mesh.parent;
            rs.index = rs.parent.children.indexOf(cube.mesh);
            rs.parent.remove(cube.mesh);
            return true;
        }
        return false;
    }

    const DETACH_GUARD_IDLE_DELAY = 5000;
    const DETACH_GUARD_BUSY_DELAY = 1800;

    function shouldUseDetachGuard() {
        return !!(state.enabled
            && state.hidden_cubes
            && state.hidden_cubes.size
            && (state.settings.hide_mode === 'detach' || (state.settings.hide_mode === 'empty_geometry' && state.settings.detach_empty_geometry_meshes)));
    }

    function shouldDeferDetachGuard() {
        if (navigation_drag_active || edit_transform_active || native_edit_transform_active || fast_move_active) return true;
        if (state.edit_mode) return true;
        if (mcmo_native_precision_bypass_active) return true;
        if (typeof isNativePrecisionToolSelected === 'function' && isNativePrecisionToolSelected()) return true;
        return false;
    }

    function scheduleDetachGuard(delay) {
        stopDetachGuard();
        if (!shouldUseDetachGuard()) return;
        detach_guard_timer = setTimeout(() => {
            detach_guard_timer = null;
            enforceDetachCubes(false);
        }, normalizeDelay(delay == null ? DETACH_GUARD_IDLE_DELAY : delay));
    }

    function enforceDetachCubes(force) {
        if (!shouldUseDetachGuard()) {
            stopDetachGuard();
            return;
        }
        if (!force && shouldDeferDetachGuard()) {
            scheduleDetachGuard(DETACH_GUARD_BUSY_DELAY);
            return;
        }
        let detached = 0;
        state.hidden_cubes.forEach(cube => {
            if (cube && cube.mesh && cube.mesh.parent) {
                if (forceDetachCube(cube)) detached++;
            }
        });
        if (detached) log('detach guard removed reattached cube meshes:', detached);
        scheduleDetachGuard(DETACH_GUARD_IDLE_DELAY);
    }

    function startDetachGuard(delay) {
        scheduleDetachGuard(delay == null ? DETACH_GUARD_BUSY_DELAY : delay);
    }

    function stopDetachGuard() {
        detach_guard_timer = cancelTimer(detach_guard_timer);
    }

    function installCubeHighlightPatch() {
        if (!state.settings.patch_cube_highlight || cube_highlight_patch) return;
        if (typeof Cube === 'undefined' || !Cube.prototype) return;
        const proto = Cube.prototype;
        const original = proto.updateHighlight;
        if (typeof original !== 'function') return;
        proto.updateHighlight = function() {
            try {
                if (state.enabled && state.settings.aggressive_suppress_cube_highlights) {
                    return;
                }
                if (state.enabled && isSmoothEditOperationMode() && suppress_update_selection_highlights) {
                    return;
                }
                if (state.enabled && state.hidden_cubes && state.hidden_cubes.has(this)) {
                    return;
                }
                if (this && this.mesh && this.mesh.userData && (this.mesh.userData.mcmo_original_cube_detached || this.mesh.userData.no_raycast || this.mesh.userData.ignore_raycast)) {
                    return;
                }
            } catch (e) {}
            return original.apply(this, arguments);
        };
        cube_highlight_patch = { proto, original, preview_items: [] };

        // 选中元素后拖动视角仍会触发 Preview.updateCubeHighlights → raycast → updateHighlight 链路。
        // 只在导航拖动期间跳过它；普通 hover / Ctrl 多选仍需要原生高亮/命中状态参与选择，不要全局禁用。
        safe(() => {
            if (typeof Preview === 'undefined' || !Preview.prototype || typeof Preview.prototype.updateCubeHighlights !== 'function') return;
            const previewProto = Preview.prototype;
            const previewOriginal = previewProto.updateCubeHighlights;
            previewProto.updateCubeHighlights = function() {
                if (state.enabled && state.settings.aggressive_suppress_cube_highlights) {
                    return;
                }
                if (state.enabled && isSmoothEditOperationMode() && suppress_update_selection_highlights) {
                    return;
                }
                if (state.enabled && state.settings.suppress_cube_highlights_when_optimized && (navigation_drag_active || navigation_pointer_down)) {
                    return;
                }
                return previewOriginal.apply(this, arguments);
            };
            cube_highlight_patch.preview_items.push({ obj: previewProto, key: 'updateCubeHighlights', original: previewOriginal });
        });
        log('Cube.updateHighlight patch installed');
    }

    function uninstallCubeHighlightPatch() {
        if (!cube_highlight_patch) return;
        cube_highlight_patch.proto.updateHighlight = cube_highlight_patch.original;
        if (Array.isArray(cube_highlight_patch.preview_items)) {
            cube_highlight_patch.preview_items.forEach(item => safe(() => { item.obj[item.key] = item.original; }));
        }
        cube_highlight_patch = null;
    }

    function installPaintModePerfPatch() {
        if (paint_mode_perf_patch) return;
        const highlightOriginal = (typeof window !== 'undefined' && typeof window.updateCubeHighlights === 'function')
            ? window.updateCubeHighlights
            : null;
        const previewProto = (typeof Preview !== 'undefined' && Preview.prototype) ? Preview.prototype : null;
        const mousemoveOriginal = previewProto && typeof previewProto.mousemove === 'function'
            ? previewProto.mousemove
            : null;
        const cleanups = [];
        const annotationItems = [];
        const orbitItems = [];
        const controlsItems = [];
        const deferredAnnotations = new Set();
        const deferredOrbitUpdates = new Set();
        const deferredControls = new Set();

        const flushPaintModeNavigationDeferredWork = function() {
            deferredControls.forEach(item => safe(() => item.original.apply(item.controls, [])));
            deferredControls.clear();
            deferredAnnotations.forEach(item => safe(() => item.original.apply(item.preview, [])));
            deferredAnnotations.clear();
            deferredOrbitUpdates.forEach(item => safe(() => item.original.apply(item.gizmo, [])));
            deferredOrbitUpdates.clear();
        };
        const setPaintModeNavigationActive = function(active) {
            if (!paint_mode_perf_patch) return;
            if (paint_mode_perf_patch.navigationActive === active) return;
            paint_mode_perf_patch.navigationActive = active;
            if (!active) flushPaintModeNavigationDeferredWork();
        };
        const shouldDeferPaintModeNavigationWork = function() {
            return !!(paint_mode_perf_patch && paint_mode_perf_patch.navigationActive && shouldUsePaintModePerfPatch() && !isPaintStrokeActive());
        };

        if (highlightOriginal) {
            safe(() => highlightOriginal.call(window, null, true));
            window.updateCubeHighlights = function() {
                if (shouldUsePaintModePerfPatch()) return;
                return highlightOriginal.apply(this, arguments);
            };
        }

        if (previewProto && mousemoveOriginal) {
            previewProto.mousemove = function(event) {
                if (event) last_pointer_event = event;
                if (shouldUsePaintModePerfPatch() && !isPaintStrokeActive()) {
                    const type = String(event && event.type || '');
                    if ((type === 'mousemove' || type === 'pointermove') && Number(event.buttons || 0) !== 0) {
                        safe(() => {
                            if (typeof Canvas !== 'undefined' && Canvas && Canvas.brush_outline && Canvas.brush_outline.parent) {
                                Canvas.brush_outline.parent.remove(Canvas.brush_outline);
                            }
                        });
                        clearBlockbenchHoverState();
                        return;
                    }
                }
                if (shouldUsePaintModePerfPatch() && isPaintModeIdleHoverEvent(event)) {
                    const type = String(event.type || '');
                    if (type === 'mousemove' || type === 'pointermove' || type === 'mouseover' || type === 'pointerover') {
                        safe(() => {
                            if (typeof Canvas !== 'undefined' && Canvas && Canvas.brush_outline && Canvas.brush_outline.parent) {
                                Canvas.brush_outline.parent.remove(Canvas.brush_outline);
                            }
                        });
                        clearBlockbenchHoverState();
                        return;
                    }
                }
                return mousemoveOriginal.apply(this, arguments);
            };
        }

        safe(() => {
            if (typeof Preview !== 'undefined' && Preview.all) {
                Preview.all.forEach(preview => {
                    if (!preview) return;
                    if (typeof preview.updateAnnotations === 'function') {
                        const item = { preview, original: preview.updateAnnotations };
                        preview.updateAnnotations = function() {
                            if (shouldDeferPaintModeNavigationWork()) {
                                deferredAnnotations.add(item);
                                return;
                            }
                            return item.original.apply(this, arguments);
                        };
                        annotationItems.push(item);
                    }
                    if (preview.orbit_gizmo && typeof preview.orbit_gizmo.update === 'function') {
                        const item = { gizmo: preview.orbit_gizmo, original: preview.orbit_gizmo.update };
                        preview.orbit_gizmo.update = function() {
                            if (shouldDeferPaintModeNavigationWork()) {
                                deferredOrbitUpdates.add(item);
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
                            if (shouldDeferPaintModeNavigationWork()) {
                                deferredControls.add(item);
                                return;
                            }
                            return item.original.apply(this, arguments);
                        };
                        controlsItems.push(item);
                    }
                });
            }
        });

        const suppressOver = function(e) {
            if (!shouldUsePaintModePerfPatch()) return false;
            if (!state.settings.suppress_hover_pointerover) return false;
            if (!e || e.__mcmo_synthetic || e.mcmo_synthetic) return false;
            if (e.type !== 'pointerover' && e.type !== 'mouseover') return false;
            if (!isPreviewCanvasEvent(e)) return false;
            stopEvent(e);
            return true;
        };

        const handlePaintModeNavigationEvent = function(e) {
            if (!paint_mode_perf_patch) return;
            const type = String(e && e.type || '');
            if (type !== 'blur' && e) last_pointer_event = e;
            if (!shouldUsePaintModePerfPatch()) {
                setPaintModeNavigationActive(false);
                return;
            }
            if (type === 'blur' || type === 'pointerup' || type === 'mouseup' || type === 'touchend' || type === 'touchcancel') {
                setPaintModeNavigationActive(false);
                return;
            }
            if (!e || !isPreviewCanvasEvent(e)) return;
            if (isPaintStrokeActive()) {
                setPaintModeNavigationActive(false);
                return;
            }
            if ((type === 'pointermove' || type === 'mousemove') && Number(e.buttons || 0) !== 0) {
                setPaintModeNavigationActive(true);
                if (!e.__mcmo_synthetic && !e.mcmo_synthetic && state.settings.synthetic_drag_move) {
                    scheduleSyntheticDragMove(e, state.settings.drag_mousemove_interval);
                    stopEvent(e);
                }
                return;
            }
            if ((type === 'pointermove' || type === 'mousemove') && Number(e.buttons || 0) === 0) {
                setPaintModeNavigationActive(false);
            }
        };

        if (typeof document !== 'undefined') {
            ['pointerover', 'mouseover'].forEach(type => {
                document.addEventListener(type, suppressOver, { capture: true, passive: false });
                cleanups.push(() => document.removeEventListener(type, suppressOver, { capture: true, passive: false }));
            });
            ['pointermove', 'mousemove', 'pointerup', 'mouseup', 'touchend', 'touchcancel'].forEach(type => {
                document.addEventListener(type, handlePaintModeNavigationEvent, { capture: true, passive: false });
                cleanups.push(() => document.removeEventListener(type, handlePaintModeNavigationEvent, { capture: true, passive: false }));
            });
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('blur', handlePaintModeNavigationEvent, true);
            cleanups.push(() => window.removeEventListener('blur', handlePaintModeNavigationEvent, true));
        }

        disposeLightweightHoverHighlight();
        paint_mode_perf_patch = {
            highlightOriginal,
            cleanups,
            previewProto,
            mousemoveOriginal,
            annotationItems,
            orbitItems,
            controlsItems,
            navigationActive: false
        };
    }

    function uninstallPaintModePerfPatch() {
        if (!paint_mode_perf_patch) return;
        paint_mode_perf_patch.cleanups.forEach(fn => safe(fn));
        paint_mode_perf_patch.annotationItems.forEach(item => safe(() => { item.preview.updateAnnotations = item.original; }));
        paint_mode_perf_patch.orbitItems.forEach(item => safe(() => { item.gizmo.update = item.original; }));
        paint_mode_perf_patch.controlsItems.forEach(item => safe(() => { item.controls.updateSceneScale = item.original; }));
        safe(() => {
            if (paint_mode_perf_patch.previewProto && paint_mode_perf_patch.mousemoveOriginal) {
                paint_mode_perf_patch.previewProto.mousemove = paint_mode_perf_patch.mousemoveOriginal;
            }
        });
        safe(() => {
            if (typeof window !== 'undefined' && paint_mode_perf_patch.highlightOriginal) {
                window.updateCubeHighlights = paint_mode_perf_patch.highlightOriginal;
                paint_mode_perf_patch.highlightOriginal.call(window, null, true);
            }
        });
        disposeLightweightHoverHighlight();
        paint_mode_perf_patch = null;
    }

    function clearBlockbenchHoverState() {
        if (!state.settings.force_clear_hover_on_navigation) return;
        safe(() => {
            if (typeof Canvas !== 'undefined') {
                Canvas.hovered = undefined;
                Canvas.hovered_element = undefined;
                Canvas.hovered_face = undefined;
                Canvas.outline = undefined;
            }
            if (typeof Project !== 'undefined') {
                Project.hovered = undefined;
            }
        });
    }

    function installHighlightErrorSuppressor() {
        if (!state.settings.suppress_highlight_errors || typeof window === 'undefined') return;
        if (window.__mcmo_highlight_error_suppressor) return;
        const handler = function(event) {
            const msg = String(event && event.message || '');
            const stack = String(event && event.error && event.error.stack || '');
            if (msg.includes("Cannot read properties of undefined (reading 'array')") && stack.includes('updateHighlight')) {
                stopEvent(event);
                return true;
            }
        };
        window.addEventListener('error', handler, true);
        window.__mcmo_highlight_error_suppressor = handler;
    }

    function uninstallHighlightErrorSuppressor() {
        if (typeof window === 'undefined') return;
        const handler = window.__mcmo_highlight_error_suppressor;
        if (handler) {
            window.removeEventListener('error', handler, true);
            delete window.__mcmo_highlight_error_suppressor;
        }
    }

    function installRaycasterPatch() {
        if (!state.settings.patch_raycaster_skip_hidden || raycaster_patch) return;
        const THREE = getTHREE();
        if (!THREE || !THREE.Raycaster || !THREE.Raycaster.prototype) return;
        const proto = THREE.Raycaster.prototype;
        const originalIntersectObject = proto.intersectObject;
        const originalIntersectObjects = proto.intersectObjects;
        proto.intersectObject = function(object, recursive, intersects) {
            if (state.enabled && state.settings.aggressive_suppress_cube_highlights && !isNativePrecisionToolSelected() && !isPrecisionRaycastToolActive()) {
                return intersects || [];
            }
            if (object && object.userData && (object.userData.mcmo_non_interactive || object.userData.mcmo_original_cube_detached || object.userData.ignore_raycast || object.userData.no_raycast)) {
                return intersects || [];
            }
            return originalIntersectObject.call(this, object, recursive, intersects);
        };
        proto.intersectObjects = function(objects, recursive, intersects) {
            if (state.enabled && state.settings.aggressive_suppress_cube_highlights && !isNativePrecisionToolSelected() && !isPrecisionRaycastToolActive()) {
                return intersects || [];
            }
            if (Array.isArray(objects)) {
                objects = objects.filter(o => !(o && o.userData && (o.userData.mcmo_non_interactive || o.userData.mcmo_original_cube_detached || o.userData.ignore_raycast || o.userData.no_raycast)));
            }
            return originalIntersectObjects.call(this, objects, recursive, intersects);
        };
        raycaster_patch = { proto, originalIntersectObject, originalIntersectObjects };
        log('Raycaster patch installed');
    }

    function uninstallRaycasterPatch() {
        if (!raycaster_patch) return;
        raycaster_patch.proto.intersectObject = raycaster_patch.originalIntersectObject;
        raycaster_patch.proto.intersectObjects = raycaster_patch.originalIntersectObjects;
        raycaster_patch = null;
    }
