import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const TARGET_DIRS = ['dist', '.output/public', 'public/data'];

async function scanFile(filePath) {
  try {
    const content = await readFile(filePath, 'utf8');
    if (content.includes('blob.vercel-storage.com')) {
      console.error(`[CHECK-IMAGES ERROR] Found forbidden Vercel Blob reference in ${filePath}`);
      process.exit(1);
    }
  } catch {
    // File or directory might not exist yet
  }
}

async function walk(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (
        entry.name.endsWith('.html') ||
        entry.name.endsWith('.json') ||
        entry.name.endsWith('.js')
      ) {
        await scanFile(fullPath);
      }
    }
  } catch {
    // Directory does not exist yet
  }
}

console.log('[check-images] Scanning build artifacts for forbidden Vercel Blob URLs...');
for (const dir of TARGET_DIRS) {
  await walk(dir);
}
console.log('[check-images] PASSED: Zero Vercel Blob references found in build artifacts.');
