import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createPrivateSftpTemporaryDirectory,
  createPrivateSftpTemporaryRoot,
  ensurePrivateSftpTemporaryRoot,
  resolveExistingSftpTemporaryFilePath,
  validateSftpTemporaryRootPath,
} from './sftp-temporary-root';

test('SFTP temporary root helpers create a private canonical temp root', async () => {
  const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmosh-sftp-root-parent-'));

  try {
    const rootPath = await createPrivateSftpTemporaryRoot(parentPath);
    assert.equal(rootPath, await fs.realpath(rootPath));

    const stats = await fs.lstat(rootPath);
    assert.equal(stats.isDirectory(), true);
    assert.equal(stats.isSymbolicLink(), false);
    if (process.platform !== 'win32') {
      assert.equal(stats.mode & 0o077, 0);
    }
  } finally {
    await fs.rm(parentPath, { force: true, recursive: true });
  }
});

test('SFTP temporary root helpers resolve only existing files inside the canonical root', async () => {
  const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmosh-sftp-root-parent-'));

  try {
    const rootPath = await createPrivateSftpTemporaryRoot(parentPath);
    const directoryPath = await createPrivateSftpTemporaryDirectory(rootPath);
    const filePath = path.join(directoryPath, 'file.txt');
    const outsidePath = path.join(parentPath, 'outside.txt');
    await fs.writeFile(filePath, 'inside', 'utf8');
    await fs.writeFile(outsidePath, 'outside', 'utf8');

    assert.equal(await resolveExistingSftpTemporaryFilePath(rootPath, filePath), await fs.realpath(filePath));
    const adjacentPath = filePath + '\u00a0';
    await fs.writeFile(adjacentPath, 'adjacent', 'utf8');
    assert.equal(await resolveExistingSftpTemporaryFilePath(rootPath, adjacentPath), await fs.realpath(adjacentPath));
    await assert.rejects(() => resolveExistingSftpTemporaryFilePath(rootPath, outsidePath), /Invalid file path/);
  } finally {
    await fs.rm(parentPath, { force: true, recursive: true });
  }
});

test('SFTP temporary root helpers restore an externally removed root at the same path', async () => {
  const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmosh-sftp-root-parent-'));

  try {
    const rootPath = await createPrivateSftpTemporaryRoot(parentPath);
    await fs.rm(rootPath, { force: true, recursive: true });

    const directoryPaths = await Promise.all(
      Array.from({ length: 4 }, () => createPrivateSftpTemporaryDirectory(rootPath)),
    );

    assert.equal(await ensurePrivateSftpTemporaryRoot(rootPath), rootPath);
    assert.equal(new Set(directoryPaths).size, directoryPaths.length);
    for (const directoryPath of directoryPaths) {
      assert.equal(path.dirname(directoryPath), rootPath);
      assert.equal((await fs.lstat(directoryPath)).isDirectory(), true);
    }
  } finally {
    await fs.rm(parentPath, { force: true, recursive: true });
  }
});

test('SFTP temporary root recovery rejects an empty root path', async () => {
  await assert.rejects(() => ensurePrivateSftpTemporaryRoot('  '), /required/);
});

test('SFTP temporary root helpers reject an unsafe replacement instead of overwriting it', async () => {
  const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmosh-sftp-root-parent-'));

  try {
    const rootPath = await createPrivateSftpTemporaryRoot(parentPath);
    await fs.rm(rootPath, { force: true, recursive: true });
    await fs.writeFile(rootPath, 'unsafe replacement', 'utf8');

    await assert.rejects(() => ensurePrivateSftpTemporaryRoot(rootPath), /real directory/);
    await assert.rejects(() => createPrivateSftpTemporaryDirectory(rootPath), /real directory/);
    assert.equal(await fs.readFile(rootPath, 'utf8'), 'unsafe replacement');
  } finally {
    await fs.rm(parentPath, { force: true, recursive: true });
  }
});

test(
  'SFTP temporary root helpers reject symlink roots and symlink files',
  { skip: process.platform === 'win32' ? 'Windows symlink creation requires elevated host policy.' : false },
  async () => {
    const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmosh-sftp-root-parent-'));

    try {
      const rootPath = await createPrivateSftpTemporaryRoot(parentPath);
      const rootLinkPath = path.join(parentPath, 'root-link');
      await fs.symlink(rootPath, rootLinkPath, 'dir');
      await assert.rejects(() => validateSftpTemporaryRootPath(rootLinkPath), /real directory/);

      const directoryPath = await createPrivateSftpTemporaryDirectory(rootPath);
      const targetPath = path.join(directoryPath, 'target.txt');
      const linkPath = path.join(directoryPath, 'link.txt');
      await fs.writeFile(targetPath, 'inside', 'utf8');
      await fs.symlink(targetPath, linkPath);

      await assert.rejects(() => resolveExistingSftpTemporaryFilePath(rootPath, linkPath), /Invalid file path/);
    } finally {
      await fs.rm(parentPath, { force: true, recursive: true });
    }
  },
);
