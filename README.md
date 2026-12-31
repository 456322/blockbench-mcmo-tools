# Blockbench MCMO Tools

A collection of Blockbench plugins and workflow tools for high-cube Minecraft Bedrock modeling.

This repository focuses on two practical problems:

- Large Cube models become slow to preview, select, move, paint, and inspect.
- Common production tasks such as corner filling, UV splitting, texture atlas merging, and recovery from bad edits are repetitive and easy to break by hand.

## What Is Included

### Multi Cube Mesh Optimizer · 2.2

[Download the plugin](https://raw.githubusercontent.com/456322/blockbench-mcmo-tools/main/plugins/multi_cube_mesh_optimizer/multi_cube_mesh_optimizer.js) · [Installation and compatibility](plugins/multi_cube_mesh_optimizer/README.md) · [Standalone project](https://github.com/456322/multi-cube-mesh-optimizer)

MCMO 2.2 caches vertex and index buffers for large Cube models while keeping native Blockbench objects available to editing tools. During a 3D paint stroke, only the Cube under the brush temporarily uses native rendering. Both viewport and document-level stroke moves use spatial-index candidates to avoid rescanning every Cube. Painting-mode UV overlays batch compatible unselected Cube wireframes into a Canvas while selected faces and unsupported elements stay on the native Vue path. Version 2.2 speeds up UV dragging, mode switches and panel resizing, and batches compatible GeckoLib models with locators in Edit and Animate.

Load `plugins/multi_cube_mesh_optimizer/multi_cube_mesh_optimizer.js` in Blockbench and enable the optimizer for the current project under **Tools**. The standalone repository provides the same plugin. Install one copy.

To rebuild the plugin from `mcmo_src/vbo/`, run the following command from this repository's root.

```bash
node plugins/multi_cube_mesh_optimizer/mcmo_build.mjs
```

### Model Load Optimizer · 1.0.0

[Download the plugin](https://raw.githubusercontent.com/456322/blockbench-mcmo-tools/main/plugins/model_load_optimizer/model_load_optimizer.js) · [Installation and details](plugins/model_load_optimizer/README.md)

This standalone plugin reduces fixed costs in large `.bbmodel`, Java block model, and single-geometry Bedrock loads. It reuses safe initialization data, batches compatible Outliner work, and schedules heavy UV and thumbnail updates after the first model frame. It keeps Blockbench's native model objects, renderer, editing tools, selection, and load events. MCMO is not required.

Load `plugins/model_load_optimizer/model_load_optimizer.js` from **File → Plugins → Load Plugin from File**. The plugin targets Blockbench 4.12.0 and later, and skips unsupported or small models automatically.

### Hidden Ghost Preview

Path: `plugins/hidden_ghost_preview/hidden_ghost_preview.js`

Shows a translucent ghost preview for hidden cubes or hidden groups when hovering the outliner. It uses caching, batched preview building, and non-interactive meshes so large hidden groups can be inspected without turning them fully visible.

### Bedrock Corner Fill

Path: `plugins/bedrock_corner_fill/bedrock_corner_fill.js`

Creates triangular corner filler placeholders from three picked points, then manages UV allocation, texture painting/cutting, grouped placeholders, preview states, and final conversion into Bedrock-compatible cube geometry.

Main features:

- Three-point corner placeholder creation.
- Automatic or manual UV allocation with conflict checks.
- Solid fill and triangle-cut texture workflows.
- Shared right-triangle or multi-cube finalization strategies.
- Editable vertex handles for adjusting placeholder points.
- A compact Blockbench panel for batch operations.

### Visual Undo Backup Manager

Path: `plugins/visual_undo_backup_manager/visual_undo_backup_manager.js`

Adds a visual history and backup workflow around Blockbench undo states. It can create snapshot files, keep a timeline, restore backups, and scan for unrecorded model changes through a guard baseline.

Main features:

- Manual and automatic backup points.
- Visual history rows for current and previous sessions.
- Timeline persistence with archive rotation.
- Guard scans for suspicious unrecorded changes.
- Repair snapshot generation for recovery workflows.

### Texture Tools

Path: `texture-tools/`

Small Blockbench plugin scripts for texture production:

- `uv_extractor.js`: splits a selected texture into per-face texture pieces, exports PNG files, creates new texture entries, and remaps UVs.
- `texture_merger.js`: packs multiple textures into one atlas, optionally rotates a tall atlas, and remaps Cube and Mesh UVs to the merged texture.

## Installation

In Blockbench:

1. Open `File > Plugins`.
2. Choose `Load Plugin from File`.
3. Select one of the plugin JavaScript files from this repository.
4. Restart Blockbench if a plugin action or panel does not appear immediately.

Recommended install files:

```text
plugins/multi_cube_mesh_optimizer/multi_cube_mesh_optimizer.js
plugins/model_load_optimizer/model_load_optimizer.js
plugins/hidden_ghost_preview/hidden_ghost_preview.js
plugins/bedrock_corner_fill/bedrock_corner_fill.js
plugins/visual_undo_backup_manager/visual_undo_backup_manager.js
texture-tools/uv_extractor.js
texture-tools/texture_merger.js
```

## Repository Layout

```text
blockbench-mcmo-tools/
  plugins/
    multi_cube_mesh_optimizer/
      mcmo_src/
      mcmo_build.mjs
      multi_cube_mesh_optimizer.js
    model_load_optimizer/
      model_load_optimizer.js
      README.md
    hidden_ghost_preview/
    bedrock_corner_fill/
    visual_undo_backup_manager/
  texture-tools/
  docs/
```

## Notes

These scripts target the desktop version of Blockbench because several tools depend on filesystem access, local plugin loading, or Node/Electron APIs.

The code is experimental and should be tested on backup copies of important models before production use.

## Chinese Summary

这是一组面向 Blockbench / Minecraft Bedrock 高复杂模型制作的插件工具链。它的目标是提升大量 Cube 模型的预览、选择、移动、绘制和编辑性能，并自动化补角、UV 拆分、贴图合并、撤销备份等重复工作流。

[MCMO 2.2](plugins/multi_cube_mesh_optimizer/README.md) 使用 VBO 缓存和合批绘制，保留 Blockbench 原生对象。绘画时只恢复正在落笔的 Cube，绘画模式的 UV 覆盖线框批量绘制。2.2 优化了 UV 拖动、模式切换、界面分隔线拖动和带定位器的 GeckoLib 模型预览。加载插件后，在工具菜单选择“优化多 Cube 模型与动画”。本仓库还提供隐藏对象预览、三点补角、可视化撤销备份、UV 拆分导出和贴图合并工具。

