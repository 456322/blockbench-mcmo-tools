(function() {
  const id = 'uv_extractor';
  const name = 'UV 提取器（逐面拆分+批量导出 / Java JSON）';

  Plugin.register(id, {
    title: name,
    author: 'Your Name',
    description: '将选中贴图上每个面单独裁剪为一张小贴图，重映射UV，批量导出PNG（修复保存丢失贴图Bug）',
    version: '3.1.0',
    min_version: '4.0.0',

    onload() {
      const act = new Action('extract_uv_split_all_export', {
        name: '拆分当前贴图（逐面拆分）并批量导出 PNG',
        icon: 'folder',
        category: 'textures',
        click() {
          splitPerFaceAndExport();
        }
      });

      if (MenuBar && MenuBar.menus && MenuBar.menus.textures) {
        MenuBar.addAction(act, 'textures');
      }
    },

    onunload() {}
  });

  // ======= 配置 =======
  const PAD = 0;
  const AVOID_DYNAMIC_BY_ROTATE = true;

  function getTextureScale(tex) { return (tex && (tex.uv_width || tex.width)) || 64; }

  function insertBeforeExt(file, insert) {
    const name = (file || 'texture') + '';
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) {
      return name.substring(0, dot) + insert + name.substring(dot);
    }
    return name + insert + '.png';
  }

  function dataUrlToBuffer(dataUrl) {
    return Buffer.from((dataUrl.split(',')[1] || ''), 'base64');
  }

  function isNodeFSAvailable() {
    try { return typeof require === 'function' && !!require('fs') && !!require('path'); }
    catch (e) { return false; }
  }

  function normalizeDirResult(res) {
    if (!res) return null;
    if (typeof res === 'string') return res;
    if (typeof res === 'object') {
      if (typeof res.path === 'string') return res.path;
      if (typeof res.file_path === 'string') return res.file_path;
      if (typeof res.filePath === 'string') return res.filePath;
      if (Array.isArray(res.filePaths) && res.filePaths[0]) return res.filePaths[0];
    }
    return null;
  }

  async function pickExportDirectory() {
    if (Blockbench && typeof Blockbench.pickDirectory === 'function') {
      try {
        const maybe = Blockbench.pickDirectory({ title: '选择导出文件夹' });
        if (maybe && typeof maybe.then === 'function') return normalizeDirResult(await maybe);
        const dirSync = normalizeDirResult(maybe);
        if (dirSync) return dirSync;
        return await new Promise((resolve) => {
          Blockbench.pickDirectory({ title: '选择导出文件夹' }, (res2) => resolve(normalizeDirResult(res2)));
        });
      } catch (e) {}
    }

    if (Blockbench && typeof Blockbench.showSaveDialog === 'function') {
      const res = await new Promise((resolve) => {
        Blockbench.showSaveDialog({
          title: '选择导出位置',
          filters: [{ name: '占位', extensions: ['txt'] }],
          default_name: 'export_here.txt'
        }, (r) => resolve(r));
      });
      const filePath = normalizeDirResult(res);
      if (!filePath) return null;
      return require('path').dirname(filePath);
    }

    return null;
  }

  function rotateCanvas90CW(src) {
    const dst = document.createElement('canvas');
    dst.width = src.height;
    dst.height = src.width;
    const ctx = dst.getContext('2d');
    ctx.translate(dst.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, 0, 0);
    return dst;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function clampInt(v, lo, hi) { return Math.max(lo, Math.min(hi, v | 0)); }

  function normalizeRotation(r) {
    r = ((r % 360) + 360) % 360;
    return Math.round(r / 90) * 90 % 360;
  }

  function buildIdAllocator() {
    const all = (Texture && (Texture.all || Texture.list || Texture.textures)) || [];
    const reserved = new Set();
    all.forEach(t => { if (t && t.id != null) reserved.add(String(t.id)); });
    let next = 0;
    return function allocId() {
      while (reserved.has(String(next))) next++;
      const id = String(next);
      reserved.add(id);
      next++;
      return id;
    };
  }

  // 核心修复：使用原生 fromDataURL 彻底避免异步双重添加导致的存盘损坏
  function writeAndCreateTexture({fs, path, exportDir, fileName, canvas, dataUrl, sourceTexture, allocId}) {
    const outPath = path.join(exportDir, fileName);
    fs.writeFileSync(outPath, dataUrlToBuffer(dataUrl));

    const tex = new Texture({
      name: fileName,
      id: allocId(),
      folder: sourceTexture.folder || '',
      namespace: sourceTexture.namespace || ''
    });

    // 原生同步加载图像数据
    tex.fromDataURL(dataUrl);

    // 强制转换为外部文件引用（这样保存 bbmodel 时才会记录文件路径而不是 base64）
    tex.internal = false;
    tex.source_overwritten = false;
    tex.path = outPath;
    tex.source = outPath;

    tex.uv_width = canvas.width;
    tex.uv_height = canvas.height;

    tex.add(false); // 添加到列表
    return tex;
  }

  function uvToPixelRect(uv, tex, texture_size, pad) {
    const u0 = uv[0] * tex.width / texture_size;
    const v0 = uv[1] * tex.height / texture_size;
    const u1 = uv[2] * tex.width / texture_size;
    const v1 = uv[3] * tex.height / texture_size;

    const x0 = Math.floor(Math.min(u0, u1)) - pad;
    const y0 = Math.floor(Math.min(v0, v1)) - pad;
    const x1 = Math.ceil(Math.max(u0, u1)) + pad;
    const y1 = Math.ceil(Math.max(v0, v1)) + pad;

    const x = clampInt(x0, 0, tex.width);
    const y = clampInt(y0, 0, tex.height);
    const w = clampInt(x1, 0, tex.width) - x;
    const h = clampInt(y1, 0, tex.height) - y;

    return { x, y, w, h };
  }

  function remapUV(oldUV, sourceTexture, texture_size, px, transform, oldW, oldH, newW, newH) {
    const u0_px = oldUV[0] * sourceTexture.width / texture_size;
    const v0_px = oldUV[1] * sourceTexture.height / texture_size;
    const u1_px = oldUV[2] * sourceTexture.width / texture_size;
    const v1_px = oldUV[3] * sourceTexture.height / texture_size;

    const x0 = u0_px - px.x;
    const y0 = v0_px - px.y;
    const x1 = u1_px - px.x;
    const y1 = v1_px - px.y;

    let nu0, nv0, nu1, nv1;

    if (transform === 'NONE') {
      nu0 = x0 * texture_size / oldW;
      nv0 = y0 * texture_size / oldH;
      nu1 = x1 * texture_size / oldW;
      nv1 = y1 * texture_size / oldH;
    } else {
      const rx0 = (oldH - 1) - y0;
      const ry0 = x0;
      const rx1 = (oldH - 1) - y1;
      const ry1 = x1;

      nu0 = rx0 * texture_size / newW;
      nv0 = ry0 * texture_size / newH;
      nu1 = rx1 * texture_size / newW;
      nv1 = ry1 * texture_size / newH;

      // 矩形内部 X 镜像
      const tmp = nu0; nu0 = nu1; nu1 = tmp;
    }

    return [
      clamp(nu0, 0, texture_size),
      clamp(nv0, 0, texture_size),
      clamp(nu1, 0, texture_size),
      clamp(nv1, 0, texture_size)
    ];
  }

  function buildFaceGroups(faceRecords) {
    const groups = new Map();

    faceRecords.forEach(rec => {
      const uv = rec.faceData.uv;
      const minU = Math.min(uv[0], uv[2]);
      const maxU = Math.max(uv[0], uv[2]);
      const minV = Math.min(uv[1], uv[3]);
      const maxV = Math.max(uv[1], uv[3]);

      const key = [minU, maxU, minV, maxV].map(v => v.toFixed(3)).join('|');

      if (!groups.has(key)) {
        groups.set(key, { minU, maxU, minV, maxV, faces: [] });
      }
      groups.get(key).faces.push(rec);
    });

    return Array.from(groups.values());
  }

  async function splitPerFaceAndExport() {
    try {
      Blockbench.showQuickMessage('开始逐面拆分并批量导出…');

      if (!Texture.selected) return Blockbench.showQuickMessage('请先选择一个贴图');
      if (!isNodeFSAvailable()) return Blockbench.showQuickMessage('当前环境无法写文件：请使用桌面版 Blockbench');

      const exportDir = await pickExportDirectory();
      if (!exportDir) return Blockbench.showQuickMessage('未选择导出文件夹，已取消');

      const fs = require('fs');
      const path = require('path');

      const sourceTexture = Texture.selected;
      const texture_size = getTextureScale(sourceTexture);
      const sourceImage = sourceTexture.img || sourceTexture.source;
      if (!sourceImage) return Blockbench.showQuickMessage('无法获取源贴图图像');

      const faceRecords = collectFacesUsingTexture(sourceTexture);
      if (faceRecords.length === 0) return Blockbench.showQuickMessage('当前贴图没有被任何面使用');

      // 初始化 Undo 记录
      const allCubes = Cube.all;
      const allMeshes = (typeof Mesh !== 'undefined' && Mesh) ? Mesh.all : [];
      const elements = allCubes.concat(allMeshes);
      Undo.initEdit({
        elements: elements,
        textures: Texture.all.slice(), // 记录旧的贴图列表
        uv_mode: true
      });

      const allocId = buildIdAllocator();
      const groups = buildFaceGroups(faceRecords);

      const srcCanvas = document.createElement('canvas');
      srcCanvas.width = sourceTexture.width;
      srcCanvas.height = sourceTexture.height;
      const srcCtx = srcCanvas.getContext('2d');
      srcCtx.drawImage(sourceImage, 0, 0);

      let texCount = 0;

      groups.forEach((group, idx) => {
        const sampleUV = group.faces[0].faceData.uv;
        const px = uvToPixelRect(sampleUV, sourceTexture, texture_size, PAD);
        if (px.w <= 0 || px.h <= 0) return;

        const oldW = px.w, oldH = px.h;

        const cutCanvas = document.createElement('canvas');
        cutCanvas.width = oldW;
        cutCanvas.height = oldH;
        cutCanvas.getContext('2d').putImageData(srcCtx.getImageData(px.x, px.y, oldW, oldH), 0, 0);

        let finalCanvas = cutCanvas;
        if (AVOID_DYNAMIC_BY_ROTATE && oldH > oldW) finalCanvas = rotateCanvas90CW(cutCanvas);

        const transform = (finalCanvas.width !== oldW || finalCanvas.height !== oldH) ? 'ROT_90_CW' : 'NONE';
        const newW = finalCanvas.width, newH = finalCanvas.height;

        const dataUrl = finalCanvas.toDataURL('image/png');
        const fileName = insertBeforeExt(sourceTexture.name, `_part_${idx}`);

        const newTex = writeAndCreateTexture({fs, path, exportDir, fileName, canvas: finalCanvas, dataUrl, sourceTexture, allocId});
        texCount++;

        group.faces.forEach(rec => {
          const face = rec.faceData;

          face.uv = remapUV(face.uv, sourceTexture, texture_size, px, transform, oldW, oldH, newW, newH);
          face.texture = newTex.uuid;

          if (typeof face.rotation === 'number') {
            let r = normalizeRotation(face.rotation);
            if (transform === 'ROT_90_CW') r = (r + 270) % 360;
            face.rotation = r;
          }
        });
      });

      Undo.finishEdit('extract and split uvs');

      if (Canvas && typeof Canvas.updateAll === 'function') Canvas.updateAll();
      if (Texture && typeof Texture.updateSelection === 'function') Texture.updateSelection();

      Blockbench.showQuickMessage(
        `完成：${faceRecords.length} 个面 → ${texCount} 张贴图（去重后）。\n输出目录:\n${exportDir}`
      );
    } catch (err) {
      console.error('[uv_extractor] fatal error', err);
      Blockbench.showQuickMessage('失败：' + (err && err.message ? err.message : err));
    }
  }

  function collectFacesUsingTexture(sourceTexture) {
    const result = [];
    if (!Outliner || !Outliner.root) return result;

    const cubes = [];
    Outliner.root.forEach(node => collectCubesRecursive(node, cubes));

    cubes.forEach(cube => {
      if (!cube.faces) return;
      for (const fk in cube.faces) {
        const faceData = cube.faces[fk];
        if (!faceData || faceData.texture !== sourceTexture.uuid) continue;
        if (!faceData.uv) continue;

        result.push({ cube, face_key: fk, faceData });
      }
    });

    return result;
  }

  function collectCubesRecursive(node, out) {
    if (!node) return;
    if (node.faces) out.push(node);
    if (node.children && node.children.length) node.children.forEach(ch => collectCubesRecursive(ch, out));
  }
})();
