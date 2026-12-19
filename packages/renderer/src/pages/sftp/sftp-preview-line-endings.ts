import { invertedEffects } from '@codemirror/commands';
import {
  type EditorState,
  type Extension,
  MapMode,
  type RangeSet,
  RangeSetBuilder,
  RangeValue,
  StateEffect,
  StateField,
  type TransactionSpec,
} from '@codemirror/state';

/** A non-LF separator attached to one normalized newline in a mixed document. */
class OriginalBreak extends RangeValue {
  // Follow the newline across insertions. Delete its marker even when a replacement adds text.
  override point = true;
  override startSide = 1;
  override endSide = 1;
  override mapMode = MapMode.TrackAfter;

  /**
   * @param separator Original bytes represented by this one CodeMirror position.
   */
  constructor(readonly separator: '\r' | '\r\n') {
    super();
  }
}

const cr = new OriginalBreak('\r');
const crlf = new OriginalBreak('\r\n');
/** Uniform separator or persistent CodeMirror markers for a mixed file. */
type LineEndings = '\n' | '\r' | '\r\n' | RangeSet<OriginalBreak>;

/**
 * Detects uniform endings without allocating a marker per line. Only mixed
 * files need positions, which CodeMirror measures with one unit per newline.
 *
 * @param source UTF-8 text received from the preview.
 * @returns Uniform separator or the original non-LF ranges in editor coordinates.
 */
const readLineEndings = (source: string): LineEndings => {
  if (!source.includes('\r')) return '\n';
  if (!source.includes('\n')) return '\r';
  if (!/\r(?!\n)|(?<!\r)\n/.test(source)) return '\r\n';

  const markers = new RangeSetBuilder<OriginalBreak>();
  let extraUnits = 0;
  for (const match of source.matchAll(/\r\n?/g)) {
    const from = match.index - extraUnits;
    const isPair = match[0] === '\r\n';
    markers.add(from, from, isPair ? crlf : cr);
    if (isPair) extraUnits += 1;
  }
  return markers.finish();
};

const restore = StateEffect.define<LineEndings>();
const endings = StateField.define<LineEndings>({
  create: () => '\n',
  update: (previous, transaction) => {
    // Grouped undo applies inverses from newest to oldest, so the last snapshot wins.
    for (let index = transaction.effects.length - 1; index >= 0; index -= 1) {
      const effect = transaction.effects[index];
      if (effect.is(restore)) return effect.value;
    }
    return typeof previous === 'string' ? previous : previous.map(transaction.changes);
  },
  provide: (field) =>
    invertedEffects.of((transaction) => {
      const previous = transaction.startState.field(field);
      return previous === transaction.state.field(field) ? [] : [restore.of(previous)];
    }),
});

/**
 * Keeps CodeMirror's default parsing of pasted text while preserving source
 * line endings for saving, dirty checks and history.
 *
 * @param source Original preview text.
 * @returns Extension for the mounted file.
 */
export const sftpPreviewLineEndings = (source: string): Extension => endings.init(() => readLineEndings(source));

/**
 * Replaces externally supplied content and its format in one transaction.
 *
 * @param state Current editor state with normalized offsets.
 * @param value Replacement preview text.
 * @returns Document changes and matching separator metadata.
 */
export const replaceSftpPreviewText = (state: EditorState, value: string): TransactionSpec => ({
  changes: { from: 0, to: state.doc.length, insert: value },
  effects: restore.of(readLineEndings(value)),
});

/**
 * Reads preview content with the file's original line endings. New breaks
 * in a mixed file keep CodeMirror's default LF.
 *
 * @param state Current preview editor state.
 * @returns Text to compare or send to SFTP.
 */
export const serializeSftpPreviewText = (state: EditorState): string => {
  const format = state.field(endings);
  if (typeof format === 'string') return state.doc.sliceString(0, undefined, format);

  const cursor = format.iter();
  const text = state.doc.toString();
  return text.replaceAll('\n', (separator, offset: number) => {
    if (!cursor.value || cursor.from !== offset) return separator;
    const original = cursor.value.separator;
    cursor.next();
    // Adjacent CR and LF would be read as a single break when the file is reopened.
    if (original === '\r' && text[offset + 1] === '\n' && (!cursor.value || cursor.from !== offset + 1)) return '\r\n';
    return original;
  });
};
