import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rollup } from 'rollup';

// 项目以解码后脚本正文作为移动端冷缓存预算，构建时对各 chunk 做保守的
// ESM 压缩：只做空白/注释与局部变量压缩，保留跨 chunk 的导入导出绑定。
async function terserChunk() {
  let minify;
  try {
    ({ minify } = await import('terser'));
  } catch {
    return null; // 未安装 terser 时回退为 Rollup 原生输出，构建不失败
  }
  return {
    name: 'station-terser',
    async renderChunk(code) {
      const result = await minify(code, {
        module: true,
        ecma: 2022,
        compress: { passes: 3, ecma: 2022, collapse_vars: true, reduce_vars: true },
        mangle: { toplevel: true },
        format: { comments: false, ecma: 2022 }
      });
      if (result.error) throw result.error;
      return { code: result.code, map: null };
    }
  };
}

export async function build(destination = resolve('dist')) {
  const staging = destination + '.build-' + process.pid;
  await mkdir(staging, { recursive: true });
  const minifier = await terserChunk();
  const bundle = await rollup({ input: 'web/desk.js', plugins: minifier ? [minifier] : [] });

  try {
    for (const mode of ['split', 'single']) {
      const dir = join(staging, mode);
      await mkdir(dir);
      await bundle.write({
        dir,
        format: 'esm',
        entryFileNames: 'desk.js',
        chunkFileNames: '[name]-[hash].js',
        inlineDynamicImports: mode === 'single'
      });
      await Promise.all(['index.html', 'station.css'].map(file =>
        copyFile(join('web', file), join(dir, file))));
    }
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally {
    await bundle.close();
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('bench/build.js')) {
  await build();
}
