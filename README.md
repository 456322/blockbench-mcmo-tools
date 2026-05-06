# Blockbench MCMO Tools

A collection of Blockbench plugins and workflow tools for high-cube Minecraft Bedrock modeling.

This repository focuses on two practical problems:

- Large Cube models become slow to preview, select, move, paint, and inspect.
- Common production tasks such as corner filling, UV splitting, texture atlas merging, and recovery from bad edits are repetitive and easy to break by hand.

## What Is Included

### Multi Cube Mesh Optimizer

Path: `plugins/multi_cube_mesh_optimizer/`

Optimizes preview performance for models with many cubes by merging visible Cube meshes into chunked Three.js meshes. When editing is needed, the plugin restores the relevant real Cube objects, then rebuilds only the affected chunks after the edit.

Main features:

- Group/chunk based mesh merging for faster preview.
- Async picking and lightweight hover logic for large scenes.
- Navigation LOD and interaction throttling while moving the camera.
- Direct edit restore flow for selected cubes or groups.
- Fast transform preview helpers for smoother move, rotate, and scale operations.
- Compatibility paths for paint mode, vertex snap, knife tools, animation mode, and UV selection.

Use the ready-to-install file:

```text
plugins/multi_cube_mesh_optimizer/multi_cube_mesh_optimizer.js
```

The source is split under `mcmo_src/`. To rebuild the install file:

```bash
node plugins/multi_cube_mesh_optimizer/mcmo_build.mjs
```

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

核心插件 `Multi Cube Mesh Optimizer` 会把多 Cube 模型按组或 Chunk 合并为 Three.js Mesh 进行快速预览，在需要编辑时自动恢复对应真实 Cube，并在编辑完成后局部重建。其他插件提供隐藏对象 Ghost 预览、三点补角、可视化撤销备份、UV 拆分导出和贴图 Atlas 合并等能力。
