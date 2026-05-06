(function() {
  const id = 'texture_merger';
  const name = '贴图合并器';

  Plugin.register(id, {
    title: name,
    author: 'Your Name',
    description: '将多张小贴图合并为一张大贴图（紧凑装箱，高>宽时旋转），像素级UV重映射',
    version: '2.6.0',
    min_version: '4.0.0',

    onload() {
      const act = new Action('merge_textures_action', {
        name: '合并所有贴图为一张大贴图（旋转版）',
        icon: 'grid_on',
        category: 'textures',
        click() {
          mergeTextures();
        }
      });

      if (MenuBar && MenuBar.menus && MenuBar.menus.textures) {
        MenuBar.addAction(act, 'textures');
      }
    },

    onunload() {}
  });

  function createRect(x, y, w, h) { return { x, y, w, h }; }

  function packBoxes(boxes, padding) {
    const areas = [];
    const w = getInitialWidth(boxes, padding);
    let finalW = 0;
    let finalH = 0;

    boxes.sort((a, b) => b.h - a.h);
    areas.push(createRect(0, 0, w, Number.MAX_VALUE));

    boxes.forEach(box => {
      for (let i = areas.length - 1; i >= 0; i--) {
        const area = areas[i];
        if (box.w > area.w || box.h > area.h) continue;

        box.x = area.x;
        box.y = area.y;
        finalH = Math.max(finalH, box.y + box.h);
        finalW = Math.max(finalW, box.x + box.w);

        if (box.w === area.w && box.h === area.h) {
          const last = areas.pop();
          if (i < areas.length) areas[i] = last;
        } else if (box.h === area.h) {
          area.x += box.w;
          area.w -= box.w;
        } else if (box.w === area.w) {
          area.y += box.h;
          area.h -= box.h;
        } else {
          areas.push(createRect(area.x + box.w, area.y, area.w - box.w, box.h));
          area.y += box.h;
          area.h -= box.h;
        }
        break;
      }
    });

    if (padding !== 0) {
      boxes.forEach(box => {
        box.w -= padding;
        box.h -= padding;
        box.x += padding;
        box.y += padding;
      });
      finalW += padding;
      finalH += padding;
    }

    return [finalW, finalH];
  }

  function getInitialWidth(boxes, padding) {
    let totalArea = 0;
    let maxW = 0;
    boxes.forEach(box => {
      box.w += padding;
      box.h += padding;
      totalArea += box.w * box.h;
      maxW = Math.max(maxW, box.w);
    });
    return Math.max(Math.ceil(Math.sqrt(totalArea)), maxW);
  }

  function rotateCanvas90CW(src) {
    const dst = document.createElement('canvas');
    dst.width = src.height;
    dst.height = src.width;
    const ctx = dst.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.translate(dst.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, 0, 0);
    return dst;
  }

  // 获取项目/模型名称
  function getModelName() {
    if (typeof Project !== 'undefined' && Project) {
      if (Project.name) return Project.name.replace(/\.[^.]+$/, '');
      if (Project.geometry_name) return Project.geometry_name;
    }
    return 'model';
  }

  function mergeTextures() {
    try {
      const allTextures = (Texture && (Texture.all || Texture.list || Texture.textures)) || [];

      if (allTextures.length === 0) return Blockbench.showQuickMessage('项目中没有贴图');
      if (allTextures.length === 1) return Blockbench.showQuickMessage('只有一张贴图，无需合并');

      // 装箱
      const rects = [];
      allTextures.forEach(tex => {
        const rect = createRect(0, 0, tex.width, tex.height);
        rect.texture = tex;
        rects.push(rect);
      });

      const padding = 0;
      const size = packBoxes(rects, padding);
      const contentW = size[0];
      const contentH = size[1];

      // 绘制图集（未旋转）
      const atlasCanvas = document.createElement('canvas');
      atlasCanvas.width = contentW;
      atlasCanvas.height = contentH;
      const ctx = atlasCanvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;

      const placementMap = new Map();

      rects.forEach(rect => {
        const img = rect.texture.img || rect.texture.source;
        if (!img) return;
        ctx.drawImage(img, rect.x, rect.y, rect.w, rect.h);

        placementMap.set(rect.texture.uuid, {
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          tex: rect.texture
        });
      });

      const needRotate = contentH > contentW;

      let finalCanvas = atlasCanvas;
      let finalW = contentW;
      let finalH = contentH;

      if (needRotate) {
        finalCanvas = rotateCanvas90CW(atlasCanvas);
        finalW = finalCanvas.width;
        finalH = finalCanvas.height;
      }

      const dataUrl = finalCanvas.toDataURL('image/png');

      const uvW = contentW;
      const uvH = contentH;

      const sides = ['north', 'east', 'south', 'west', 'up', 'down'];

      // 继承第一张贴图的属性
      const firstTex = allTextures[0];
      const modelName = getModelName();
      const atlasName = modelName + '_atlas';

      const newTexture = new Texture({
        mode: 'bitmap',
        name: atlasName,
        keep_size: true
      });

      // 继承第一张贴图的 folder / namespace / id
      newTexture.folder = firstTex.folder || '';
      newTexture.namespace = firstTex.namespace || '';

      // id 不重复
      const allTexIds = new Set();
      allTextures.forEach(t => { if (t && t.id != null) allTexIds.add(String(t.id)); });
      // 优先用第一张贴图的 id
      if (firstTex.id != null && !allTexIds.has('__used__' + firstTex.id)) {
        newTexture.id = String(firstTex.id);
      } else {
        let nextId = 0;
        while (allTexIds.has(String(nextId))) nextId++;
        newTexture.id = String(nextId);
      }

      const allCubes = Cube.all;
      const allMeshes = (typeof Mesh !== 'undefined' && Mesh) ? Mesh.all : [];
      const elements = allCubes.concat(allMeshes);
      const oldTextures = allTextures.slice();

      Undo.initEdit({
        elements: elements,
        textures: oldTextures,
        bitmap: true,
        uv_mode: true
      });

      oldTextures.forEach(t => t.remove(true));

      newTexture.fromDataURL(dataUrl).add(false).select();
      newTexture.uv_width = uvW;
      newTexture.uv_height = uvH;
      newTexture.width = finalW;
      newTexture.height = finalH;

      Project.texture_width = uvW;
      Project.texture_height = uvH;

      // 修复后的旋转变换：用 contentH 而不是 contentH-1
      function transformPx(px_x, px_y) {
        if (!needRotate) return { x: px_x, y: px_y };
        return {
          x: contentH - px_y,
          y: px_x
        };
      }

      // 重映射 Cube
      Cube.all.forEach(cube => {
        let toApplySides = [];

        if (cube.box_uv) {
          const north = cube.faces['north'];
          const p = placementMap.get(north.texture);
          if (p) {
            let ox = p.x;
            let oy = p.y;
            if (needRotate) {
              const t = transformPx(ox, oy);
              ox = t.x;
              oy = t.y;
            }
            cube.uv_offset[0] += ox;
            cube.uv_offset[1] += oy;
          }
          toApplySides = north.texture !== false;
        } else {
          sides.forEach(side => {
            const face = cube.faces[side];
            if (!face || face.texture === false) return;

            const p = placementMap.get(face.texture);
            if (!p) return;

            const oldTex = p.tex;
            const oldScaleU = oldTex.uv_width || oldTex.width;
            const oldScaleV = oldTex.uv_height || oldTex.height;

            const u0_px = face.uv[0] * oldTex.width / oldScaleU;
            const v0_px = face.uv[1] * oldTex.height / oldScaleV;
            const u1_px = face.uv[2] * oldTex.width / oldScaleU;
            const v1_px = face.uv[3] * oldTex.height / oldScaleV;

            const a0_x = u0_px + p.x;
            const a0_y = v0_px + p.y;
            const a1_x = u1_px + p.x;
            const a1_y = v1_px + p.y;

            if (!needRotate) {
              face.uv = [a0_x, a0_y, a1_x, a1_y];
            } else {
              const t0 = transformPx(a0_x, a0_y);
              const t1 = transformPx(a1_x, a1_y);

              face.uv = [t1.x, t0.y, t0.x, t1.y];

              if (typeof face.rotation === 'number') {
                face.rotation = (((face.rotation % 360) + 360) % 360 + 270) % 360;
              }
            }

            if (face.texture !== false) toApplySides.push(side);
          });
        }

        if (toApplySides !== false && toApplySides.length > 0) {
          cube.applyTexture(newTexture, toApplySides);
        }
      });

      // 重映射 Mesh
      if (typeof Mesh !== 'undefined' && Mesh) {
        Mesh.all.forEach(mesh => {
          let applied = false;

          Object.keys(mesh.faces).forEach(key => {
            const face = mesh.faces[key];
            if (!face || face.texture === false) return;

            const p = placementMap.get(face.texture);
            if (!p) return;

            const oldTex = p.tex;
            const oldScaleU = oldTex.uv_width || oldTex.width;
            const oldScaleV = oldTex.uv_height || oldTex.height;

            Object.keys(face.uv).forEach(vkey => {
              const uv = face.uv[vkey];

              const u_px = uv[0] * oldTex.width / oldScaleU;
              const v_px = uv[1] * oldTex.height / oldScaleV;

              const a_x = u_px + p.x;
              const a_y = v_px + p.y;

              if (!needRotate) {
                uv[0] = a_x;
                uv[1] = a_y;
              } else {
                const t = transformPx(a_x, a_y);
                uv[0] = t.x;
                uv[1] = t.y;
              }

              applied = true;
            });
          });

          if (applied) mesh.applyTexture(newTexture, true);
        });
      }

      Undo.finishEdit('merged textures');

      if (Canvas && typeof Canvas.updateAll === 'function') Canvas.updateAll();

      Blockbench.showQuickMessage(
        `合并完成：${oldTextures.length} 张贴图 → ${finalW}×${finalH}（${atlasName}）` +
        (needRotate ? '（已旋转避免动画贴图）' : '')
      );
    } catch (err) {
      console.error('[texture_merger] fatal error', err);
      Blockbench.showQuickMessage('合并失败：' + (err && err.message ? err.message : err));
    }
  }
})();
