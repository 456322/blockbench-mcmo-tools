    function registerAction(id, options) {
        const action = new Action(id, options);
        actions.push(action);
        return action;
    }

    function registerUI() {
        const optimize_action = registerAction('mcmo_optimize_model', {
            name: '优化多 Cube 模型',
            description: '按 Group Chunk 合并 Cube 渲染',
            icon: 'view_in_ar',
            category: 'tools',
            click: () => optimizeModel(false)
        });
        const restore_action = registerAction('mcmo_restore_model', {
            name: '恢复 Cube 渲染',
            description: '删除优化 Mesh，恢复原 Cube Mesh',
            icon: 'visibility',
            category: 'tools',
            click: () => restoreModel(false)
        });
        const rebuild_action = registerAction('mcmo_rebuild_model', {
            name: '重建优化 Mesh',
            icon: 'refresh',
            category: 'tools',
            click: () => rebuildOptimized(false)
        });
        const group_manager_action = registerAction('mcmo_group_manager', {
            name: 'MCMO 组管理 / Chunk 统计',
            icon: 'account_tree',
            category: 'tools',
            click: openGroupManager
        });
        const culled_action = registerAction('mcmo_toggle_culled_faces', {
            name: '切换构建模式：当前 ' + state.settings.build_mode,
            description: '在普通合并 simple 与内部贴合面剔除 culled_faces 之间切换',
            icon: 'filter_alt',
            category: 'tools',
            click() {
                state.settings.build_mode = state.settings.build_mode === 'culled_faces' ? 'simple' : 'culled_faces';
                if (culled_action) culled_action.name = '切换构建模式：当前 ' + state.settings.build_mode;
                quick('MCMO 构建方式：' + state.settings.build_mode);
                if (state.enabled) optimizeModel(false);
            }
        });
        const chunk_mode_action = registerAction('mcmo_toggle_chunk_mode', {
            name: '切换 Chunk 模式',
            description: '在 root 与 group 之间切换。移动视角卡顿时建议 root；编辑局部更新时建议 group。',
            icon: 'select_all',
            category: 'tools',
            click() {
                state.settings.chunk_mode = state.settings.chunk_mode === 'root' ? 'group' : 'root';
                quick('MCMO Chunk 模式：' + state.settings.chunk_mode);
                if (state.enabled) optimizeModel(false);
            }
        });
        const edit_mode_action = registerAction('mcmo_enter_edit_mode', {
            name: 'MCMO 进入编辑模式',
            description: '切换为按组 Chunk，并暂停查看模式的鼠标拦截，便于局部恢复和编辑',
            icon: 'edit',
            category: 'tools',
            click: () => enterEditMode(false)
        });
        const view_mode_action = registerAction('mcmo_exit_edit_mode', {
            name: 'MCMO 返回查看模式',
            description: '重建已恢复组并恢复查看模式鼠标优化',
            icon: 'visibility',
            category: 'tools',
            click: () => exitEditMode(false)
        });
        const restore_group_action = registerAction('mcmo_restore_selected_group', {
            name: 'MCMO 恢复选中所在组',
            description: '恢复当前选中 Cube 所在组的真实 Cube 供编辑',
            icon: 'select_all',
            category: 'tools',
            click: () => restoreSelectedGroupForEdit(false)
        });
        const rebuild_group_action = registerAction('mcmo_rebuild_restored_groups', {
            name: 'MCMO 重建已恢复组',
            description: '编辑完成后只重建已恢复的组/Chunk',
            icon: 'published_with_changes',
            category: 'tools',
            click: () => rebuildRestoredChunks(false)
        });
        const collapse_action = registerAction('mcmo_collapse_all_groups', {
            name: '收起所有组',
            icon: 'unfold_less',
            category: 'tools',
            click: collapseAllGroups
        });
        const settings_action = registerAction('mcmo_settings', {
            name: '多 Cube 优化器设置',
            icon: 'settings',
            category: 'tools',
            click: openSettingsDialog
        });

        if (typeof MenuBar !== 'undefined' && MenuBar.addAction) {
            safe(() => MenuBar.addAction(optimize_action, 'tools'));
            safe(() => MenuBar.addAction(restore_action, 'tools'));
            safe(() => MenuBar.addAction(rebuild_action, 'tools'));
            safe(() => MenuBar.addAction(edit_mode_action, 'tools'));
            safe(() => MenuBar.addAction(view_mode_action, 'tools'));
            safe(() => MenuBar.addAction(restore_group_action, 'tools'));
            safe(() => MenuBar.addAction(rebuild_group_action, 'tools'));
            safe(() => MenuBar.addAction(group_manager_action, 'tools'));
            safe(() => MenuBar.addAction(culled_action, 'tools'));
            safe(() => MenuBar.addAction(chunk_mode_action, 'tools'));
            safe(() => MenuBar.addAction(collapse_action, 'tools'));
            safe(() => MenuBar.addAction(settings_action, 'tools'));
        }
    }

    function unregisterUI() {
        actions.forEach(action => safe(() => action.delete && action.delete()));
        actions = [];
    }
