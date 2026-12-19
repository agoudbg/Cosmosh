import assert from 'node:assert/strict';
import test from 'node:test';

import { history, redo, undo } from '@codemirror/commands';
import { EditorState, type Transaction } from '@codemirror/state';
import type { ApiSftpEntry } from '@cosmosh/api-contract';

import { replaceSftpPreviewText, serializeSftpPreviewText, sftpPreviewLineEndings } from './sftp-preview-line-endings';
import { isSftpTextPreviewEntry, resolveSftpPreviewLanguage } from './sftp-utils';

/**
 * Creates a regular SFTP file entry for preview-classification tests.
 *
 * @param name Remote file name.
 * @param extension Optional API-provided extension override.
 * @returns Complete SFTP entry fixture.
 */
const createFileEntry = (name: string, extension = ''): ApiSftpEntry => ({
  name,
  path: `/srv/${name}`,
  parentPath: '/srv',
  type: 'file',
  size: 128,
  mode: 0o100644,
  permissions: '-rw-r--r--',
  permissionOctal: '0644',
  uid: 1000,
  gid: 1000,
  modifiedAt: '2026-07-27T00:00:00.000Z',
  accessedAt: '2026-07-27T00:00:00.000Z',
  extension,
  shellEscapedPath: `'/srv/${name}'`,
  isHidden: name.startsWith('.'),
});

/**
 * Runs the editor's history commands against real CodeMirror transactions.
 *
 * @param source Initial preview text.
 * @returns A command target that applies dispatched changes to its state.
 */
const createPreviewEditor = (source: string) => {
  const editor = {
    state: EditorState.create({ doc: source, extensions: [history(), sftpPreviewLineEndings(source)] }),
    dispatch: (transaction: Transaction) => {
      editor.state = transaction.state;
    },
  };
  return editor;
};

test('SFTP preview edits retain the source line ending across inserts, paste and undo', () => {
  for (const separator of ['\n', '\r\n', '\r']) {
    const original = ['first', '第二行', ''].join(separator);
    const editor = createPreviewEditor(original);
    editor.dispatch(editor.state.update({ changes: { from: 0, insert: 'A\nB\r\n' } }));
    assert.equal(editor.state.doc.lines, 5);
    assert.equal(serializeSftpPreviewText(editor.state), 'A' + separator + 'B' + separator + original);
    assert.ok(undo(editor));
    assert.equal(serializeSftpPreviewText(editor.state), original);
  }
});

test('SFTP preview keeps mixed endings on their lines through multiple edits, undo and redo', () => {
  const original = '🌍\r\nsecond\nthird\rlast\r\n';
  const editor = createPreviewEditor(original);
  const { doc } = editor.state;
  editor.dispatch(
    editor.state.update({
      changes: [
        { from: 0, insert: 'new\n' },
        { from: doc.line(1).to, to: doc.line(2).from },
        { from: doc.line(3).to, insert: '!' },
        { from: doc.line(4).from, insert: 'x' },
      ],
    }),
  );
  const changed = 'new\n🌍second\nthird!\rxlast\r\n';
  assert.equal(serializeSftpPreviewText(editor.state), changed);
  assert.ok(undo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), original);
  assert.ok(redo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), changed);
});

test('Replacing a mixed-file newline with text leaves subsequent endings intact', () => {
  const editor = createPreviewEditor('one\r\ntwo\nthree\rfour');
  editor.dispatch(editor.state.update({ changes: { from: 3, to: 4, insert: ' + ' } }));
  assert.equal(serializeSftpPreviewText(editor.state), 'one + two\nthree\rfour');
});

test('SFTP preview keeps two logical breaks when an edit brings CR and LF together', () => {
  const original = 'a\rb\nc\r\r\n';
  const editor = createPreviewEditor(original);
  editor.dispatch(editor.state.update({ changes: { from: 2, to: 3 } }));
  const saved = serializeSftpPreviewText(editor.state);
  assert.equal(EditorState.create({ doc: saved }).doc.toString(), editor.state.doc.toString());
  assert.equal(saved, 'a\r\n\nc\r\r\n');
  assert.ok(undo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), original);
});

test('SFTP preview restores all mixed separators in a grouped undo', () => {
  const original = 'a\r\n\rb\nc';
  const editor = createPreviewEditor(original);
  for (let index = 0; index < 2; index += 1) {
    editor.dispatch(editor.state.update({ changes: { from: 1, to: 2 }, userEvent: 'delete.forward' }));
  }
  assert.equal(serializeSftpPreviewText(editor.state), 'ab\nc');
  assert.ok(undo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), original);
  assert.ok(redo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), 'ab\nc');
});

test('SFTP preview replaces external text using editor offsets and its incoming format', () => {
  const original = 'a\r\nb\r\n';
  const editor = createPreviewEditor(original);
  const replacement = 'one\ntwo\rthree';
  editor.dispatch(editor.state.update(replaceSftpPreviewText(editor.state, replacement)));
  assert.equal(serializeSftpPreviewText(editor.state), replacement);
  assert.ok(undo(editor));
  assert.equal(serializeSftpPreviewText(editor.state), original);
});

test('SFTP text preview recognizes expanded source, config, data, and documentation extensions', () => {
  const supportedNames = [
    'workflow.ahk',
    'template.j2',
    'request.http',
    'map.geojson',
    'scene.wgsl',
    'project.storyboard',
    'main.rs',
    'app.svelte',
    'schema.graphql',
    'deployment.tf',
    'service.timer',
    'settings.jsonc',
    'events.ndjson',
    'notes.rst',
    'style.less',
    'public.pem',
  ];

  supportedNames.forEach((name) => {
    assert.equal(isSftpTextPreviewEntry(createFileEntry(name)), true, name);
  });
});

test('SFTP text preview recognizes conventional extensionless names and variants', () => {
  const supportedNames = [
    '.bash_history',
    '.env.production',
    '.mysql_history',
    '.node_repl_history',
    '.psql_history',
    '.python_history',
    '.tool-versions',
    '.zshrc',
    '.zsh_history',
    'CODEOWNERS',
    'CONTRIBUTING',
    'CMakeLists.txt',
    'Containerfile.dev',
    'Dockerfile.production',
    'Earthfile',
    'Fastfile',
    'Jenkinsfile',
    'Jenkinsfile.dev',
    'LICENSE',
    'LICENSE-APACHE',
    'Podfile',
    'SECURITY',
  ];

  supportedNames.forEach((name) => {
    assert.equal(isSftpTextPreviewEntry(createFileEntry(name)), true, name);
  });
});

test('SFTP text preview keeps known binary formats and non-file entries unsupported', () => {
  const unsupportedNames = ['archive.zip', 'certificate.der', 'database.sqlite', 'document.pdf', 'image.png'];

  unsupportedNames.forEach((name) => {
    assert.equal(isSftpTextPreviewEntry(createFileEntry(name)), false, name);
  });

  assert.equal(
    isSftpTextPreviewEntry({
      ...createFileEntry('README.md'),
      type: 'directory',
    }),
    false,
  );
});

test('SFTP preview language mapping covers newly supported web, data, and shell variants', () => {
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('index.cjs')), 'javascript');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('worker.mts')), 'typescript');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('settings.jsonc')), 'json');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('map.geojson')), 'json');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('guide.mdx')), 'markdown');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('guide.qmd')), 'markdown');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('style.less')), 'css');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('app.svelte')), 'html');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('template.j2')), 'html');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('project.storyboard')), 'html');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.env.local')), 'shell');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.bashrc')), 'shell');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.bash_history')), 'shell');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.psql_history')), 'sql');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.python_history')), 'python');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('.node_repl_history')), 'javascript');
  assert.equal(resolveSftpPreviewLanguage(createFileEntry('main.rs')), 'plaintext');
});
