# Model Load Optimizer 1.0.0

Standalone Blockbench plugin for reducing the fixed cost of opening and switching large Cube models. It does not replace Blockbench's renderer and does not require MCMO.

[Download `model_load_optimizer.js`](https://raw.githubusercontent.com/456322/blockbench-mcmo-tools/main/plugins/model_load_optimizer/model_load_optimizer.js)

## Supported formats

- Blockbench project files (`.bbmodel`)
- Java block models (`.json`)
- Single-geometry Bedrock entity models (`.geo.json`)

The optimization activates for models with at least 128 Cubes. Smaller models and unsupported import paths use Blockbench's original code.

## What it changes

- Reuses the compatible viewport unit geometry during Cube initialization.
- Avoids repeated linear membership scans while the native loader registers fresh Cubes.
- Batches safe temporary Outliner work for complete project trees.
- Reuses compatible texture indices during the first texture refresh.
- Defers large UV-panel work until the first model frame when the panel is showing all elements.
- Reuses the main viewport renderer for supported recent-project thumbnails, with native fallback on any mismatch or failure.
- Keeps native model objects, materials, selection, editing, and loading events available to Blockbench and other plugins.

The plugin restores every temporary patch when loading ends, when a path is skipped, or when the plugin is unloaded. It does not modify model files or MCMO settings.

## Install

In Blockbench, open **File → Plugins → Load Plugin from File** and select `model_load_optimizer.js`. A restart is not required for the plugin itself. Install one copy only.

The plugin declares `min_version: 4.12.0` and can be used independently from MCMO 2.0-Preview.

For diagnostics, run the following in the Blockbench developer console.

```js
window.__model_load_optimizer.getStats()
window.__model_load_optimizer.getSessionStats()
```

The values describe the last matched load or project switch. They are diagnostic data, not a guarantee of a fixed load time on every machine.

## License

MIT. See the repository [LICENSE](../../LICENSE).
