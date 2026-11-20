// skill-inline-autocomplete.ts — inline /skill completion anywhere in the prompt.
//
// Pi's built-in slash menu only opens on line 0. This stacks a provider that
// suggests skills when you type "/" in ordinary text ("fix this /zer") and
// inserts the explicit "/skill:<name>" command on accept.
//
// Derived from zereight/pi-skill-inline-autocomplete (MIT) for the skill-only
// scope, and from datspike/pi-inline-slash-extension for reading the command
// catalog through pi.getCommands() instead of re-resolving skill paths.
// Unlike that extension, this one does not offer file/folder path completion.
//
// Local file: updates are not handled by `pi update --extensions`. Re-check
// against the host SDK after Pi upgrades.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";

const MAX_SUGGESTIONS = 20;

// Composition protocol shared with queue-steer.ts: editor factories carry the
// set of installed features under a global symbol so wrappers can stack and
// each wrapper can restore the factory that preceded it on reload.
const EDITOR_FEATURES = Symbol.for("@tmustier/pi-editor-features");
const SKILL_PICKER_FEATURE = "skill-inline-autocomplete";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type ComposedEditorFactory = EditorFactory & { [EDITOR_FEATURES]?: ReadonlySet<string> };

function editorFeatures(factory: EditorFactory | undefined): ReadonlySet<string> {
  return (factory as ComposedEditorFactory | undefined)?.[EDITOR_FEATURES] ?? new Set();
}

type SkillEntry = { name: string; description: string };

/**
 * Text before the cursor, split into the token the cursor sits in. Mirrors the
 * delimiters core uses for path tokens so that "/sk" inside "see (/sk" is seen
 * as its own token.
 */
function currentToken(textBeforeCursor: string): string {
  const delimiters = /[\s"'=]+/g;
  let last = -1;
  let match: RegExpExecArray | null;
  while ((match = delimiters.exec(textBeforeCursor)) !== null) {
    last = match.index + match[0].length - 1;
  }
  let token = textBeforeCursor.slice(last + 1);
  // Drop opening wrappers such as "(", "[", "{", "<", "`" that core also strips.
  const wrapper = /^[[({<`]+/.exec(token);
  if (wrapper) token = token.slice(wrapper[0].length);
  return token;
}

/** The token is a slash token this provider owns (skills only, never core paths). */
function extractPrefix(textBeforeCursor: string): string | undefined {
  const token = currentToken(textBeforeCursor);
  return token.startsWith("/") ? token : undefined;
}

function isCoreSlashContext(cursorLine: number, textBeforeCursor: string): boolean {
  return cursorLine === 0 && textBeforeCursor.trimStart().startsWith("/");
}

/** Skill commands are named "skill:<name>"; keep the short name for matching. */
function loadSkillEntries(pi: ExtensionAPI): SkillEntry[] {
  return pi
    .getCommands()
    .filter((command) => command.source === "skill")
    .map((command) => ({
      name: command.name.replace(/^skill:/, ""),
      description: command.description ?? "",
    }));
}

function toItem(skill: SkillEntry): AutocompleteItem {
  return { value: `/skill:${skill.name}`, label: skill.name, description: skill.description };
}

function suggestionsFor(skills: SkillEntry[], query: string): AutocompleteItem[] {
  if (!query.trim()) return skills.slice(0, MAX_SUGGESTIONS).map(toItem);
  return fuzzyFilter(skills, query, (skill) => `${skill.name} ${skill.description}`)
    .slice(0, MAX_SUGGESTIONS)
    .map(toItem);
}

function createProvider(current: AutocompleteProvider, getSkills: () => SkillEntry[]): AutocompleteProvider {
  return {
    // Without this the editor never asks for suggestions mid-line while typing.
    triggerCharacters: ["/"],

    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      if (isCoreSlashContext(cursorLine, beforeCursor)) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      const prefix = extractPrefix(beforeCursor);
      if (prefix === undefined) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      // The token starts with "/": this provider owns it. Never delegate, so
      // core's file/folder path suggestions (extractPathPrefix) never appear
      // for a slash token.
      if (options.signal.aborted) return null;

      const skills = getSkills();
      if (skills.length === 0) return null;

      const query = prefix.startsWith("/skill:") ? prefix.slice("/skill:".length) : prefix.slice(1);
      const items = suggestionsFor(skills, query);
      if (items.length === 0) return null;
      return { items, prefix };
    },

    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      // Inline skill token: replace just the token. Core would insert a second
      // "/" for tokens at the start of a line ("/sk" -> "//skill:name").
      if (!isCoreSlashContext(cursorLine, beforeCursor) && extractPrefix(beforeCursor) === prefix) {
        const currentLine = lines[cursorLine] ?? "";
        const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
        const afterCursor = currentLine.slice(cursorCol);
        const newLine = beforePrefix + item.value + afterCursor;
        const newLines = [...lines];
        newLines[cursorLine] = newLine;
        return {
          lines: newLines,
          cursorLine,
          cursorCol: beforePrefix.length + item.value.length,
        };
      }
      return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },

    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      if (extractPrefix(beforeCursor) !== undefined) return true;
      return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },
  };
}

// ---------------------------------------------------------------------------
// Editor wrapper: force the autocomplete popup to open for inline "/" tokens.
//
// Pi's editor only auto-triggers on "/" at the start of the message and refuses
// "/" in setAutocompleteTriggerCharacters, so a mid-line "/skill:" never opens
// the popup on its own (Tab still works). The editor exposes the needed hooks
// as private-but-runtime methods; datspike/pi-inline-slash-extension relies on
// the same three. If a Pi upgrade removes them, the wrapper degrades to the
// pre-wrapper behaviour instead of breaking the editor.
// ---------------------------------------------------------------------------

const EDITOR_PATCHED = Symbol.for("@pi-skill-inline-autocomplete.patched");

type EditorLike = {
  handleInput(data: string): void;
  getText(): string;
  getLines(): string[];
  getCursor(): { line: number; col: number };
  isShowingAutocomplete?(): boolean;
  tryTriggerAutocomplete?(explicitTab?: boolean): void;
  updateAutocomplete?(): void;
};

type Snapshot = { text: string; cursorLine: number; cursorCol: number };

function readSnapshot(editor: EditorLike): Snapshot | null {
  try {
    const cursor = editor.getCursor();
    return { text: editor.getText(), cursorLine: cursor.line, cursorCol: cursor.col };
  } catch {
    return null;
  }
}

function snapshotChanged(before: Snapshot, after: Snapshot): boolean {
  return before.text !== after.text || before.cursorLine !== after.cursorLine || before.cursorCol !== after.cursorCol;
}

/** True when the cursor sits in a mid-line "/" token this provider owns. */
function isInlineSlashToken(editor: EditorLike, snapshot: Snapshot): boolean {
  const lines = editor.getLines();
  const beforeCursor = (lines[snapshot.cursorLine] ?? "").slice(0, snapshot.cursorCol);
  if (isCoreSlashContext(snapshot.cursorLine, beforeCursor)) return false;
  const prefix = extractPrefix(beforeCursor);
  // Require at least one character after "/" so prose like "a / b" stays quiet.
  return prefix !== undefined && prefix.length > 1;
}

function patchEditorAutocompleteTrigger(editor: EditorLike): void {
  const candidate = editor as EditorLike & { [EDITOR_PATCHED]?: boolean };
  if (candidate[EDITOR_PATCHED]) return;
  if (
    typeof editor.isShowingAutocomplete !== "function"
    || typeof editor.tryTriggerAutocomplete !== "function"
    || typeof editor.updateAutocomplete !== "function"
  ) {
    return;
  }
  candidate[EDITOR_PATCHED] = true;

  const handleInput = editor.handleInput.bind(editor);
  const isShowingAutocomplete = editor.isShowingAutocomplete.bind(editor);
  const tryTriggerAutocomplete = editor.tryTriggerAutocomplete.bind(editor);
  const updateAutocomplete = editor.updateAutocomplete.bind(editor);

  editor.handleInput = (data: string) => {
    const before = readSnapshot(editor);
    handleInput(data);
    const after = readSnapshot(editor);
    if (!before || !after || !snapshotChanged(before, after)) return;

    if (!isInlineSlashToken(editor, after)) return;

    if (isShowingAutocomplete()) {
      updateAutocomplete();
    } else {
      tryTriggerAutocomplete();
    }
  };
}

let baseEditorFactory: EditorFactory | undefined;
let baseEditorFactoryCaptured = false;

function installEditor(ctx: ExtensionContext): void {
  if (ctx.mode !== "tui") return;

  const previousFactory = ctx.ui.getEditorComponent();
  const features = editorFeatures(previousFactory);
  if (features.has(SKILL_PICKER_FEATURE)) return;

  const factory = ((tui, theme, keybindings) => {
    const editor = (previousFactory?.(tui, theme, keybindings)
      ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true })) as unknown as EditorLike;
    patchEditorAutocompleteTrigger(editor);
    return editor as unknown as ReturnType<EditorFactory>;
  }) as ComposedEditorFactory;
  factory[EDITOR_FEATURES] = new Set([...features, SKILL_PICKER_FEATURE]);

  if (!baseEditorFactoryCaptured) {
    baseEditorFactory = previousFactory;
    baseEditorFactoryCaptured = true;
  }
  ctx.ui.setEditorComponent(factory);
}

export default function skillInlineAutocomplete(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;

    installEditor(ctx);

    let skills: SkillEntry[] | undefined;
    const getSkills = (): SkillEntry[] => {
      if (skills === undefined) {
        try {
          skills = loadSkillEntries(pi);
        } catch {
          skills = [];
        }
      }
      return skills;
    };

    ctx.ui.addAutocompleteProvider((current) => createProvider(current, getSkills));
  });

  // On reload, unwrap before the runtime is swapped so the next session_start
  // re-wraps the pre-extension factory with a fresh closure (same protocol as
  // queue-steer.ts).
  pi.on("session_shutdown", (_event, ctx) => {
    if (!ctx.hasUI) return;
    const currentFactory = ctx.ui.getEditorComponent();
    if (baseEditorFactoryCaptured && currentFactory && editorFeatures(currentFactory).has(SKILL_PICKER_FEATURE)) {
      ctx.ui.setEditorComponent(baseEditorFactory);
    }
    baseEditorFactory = undefined;
    baseEditorFactoryCaptured = false;
  });
}