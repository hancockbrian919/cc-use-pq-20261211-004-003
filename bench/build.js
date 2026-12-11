import { copyFile, mkdir, rename, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rollup } from 'rollup';

// 发布产物不做标识符压缩（保持可读与可审计），仅逐行去掉缩进与行尾空白：
// web 源码不含模板字符串或跨行字符串，换行与分号保持不变，语义完全一致。
async function trimWhitespace(directory) {
  const files = await readdir(directory);
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const path = join(directory, file);
    const source = await readFile(path, 'utf8');
    const trimmed = source.split('\n').map(line => line.trim()).join('\n');
    if (trimmed !== source) await writeFile(path, trimmed);
  }
}

export async function build(destination = resolve('dist')) {
  const staging = destination + '.build-' + process.pid;
  await mkdir(staging, { recursive: true });
  const bundle = await rollup({ input: 'web/desk.js' });

  try {
    for (const mode of ['split', 'single']) {
      const dir = join(staging, mode);
      await mkdir(dir);
      await bundle.write({
        dir,
        format: 'esm',
        entryFileNames: 'desk.js',
        chunkFileNames: '[name]-[hash].js',
        inlineDynamicImports: mode === 'single',
        compact: true
      });
      await trimWhitespace(dir);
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
