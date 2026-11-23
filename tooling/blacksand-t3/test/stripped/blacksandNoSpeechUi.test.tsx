// Copied to apps/web/src/ in a stripped upstream checkout and run there (rules speech/web-file,
// speech/web-no-dictation-*, speech/no-voice-settings, speech/no-voice-settings-icon,
// speech/no-dictation-default, speech/no-dictation-keybinding, speech/remove): the web app offers no Voice settings and no microphone or dictation control,
// and submitting a comment or a message sends the draft as it is.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  ComposerSpeechButton,
  ComposerSpeechRecordingPill,
  PreviewAnnotationSpeech,
  SpeechTextField,
  TextFieldSpeechControls,
  VoiceInputSetup,
  useDictationShortcut,
  useEnvironmentSpeechInput,
  useTextFieldSpeech,
} from "~/blacksandNoSpeech";
import { compileResolvedKeybindingsConfig, mergeWithDefaultKeybindings } from "@t3tools/shared/keybindings";
import { buildKeybindingCommandOptions, buildKeybindingRows } from "./components/settings/KeybindingsSettings.logic";
import { SETTINGS_SEARCH_ITEMS, SETTINGS_SECTION_LABELS, settingsNavGroups } from "./components/settings/settingsSearch";

// The sidebar's groups, Secrets included: all of them.
const SETTINGS_NAV_GROUPS = settingsNavGroups(true);

const SRC = import.meta.dirname;

describe("blacksand: no dictation in the web app", () => {
  it("Settings has no Voice page: not in the sidebar, not in search, no route", () => {
    const paths: ReadonlyArray<string> = SETTINGS_NAV_GROUPS.flatMap((group) => group.paths);
    expect(paths).toContain("/settings/keybindings");
    expect(paths).not.toContain("/settings/voice");
    expect(Object.keys(SETTINGS_SECTION_LABELS)).not.toContain("/settings/voice");
    const items = SETTINGS_SEARCH_ITEMS as ReadonlyArray<{ readonly id: string; readonly to: string }>;
    expect(items.length).toBeGreaterThan(20);
    expect(items.filter((item) => item.to === "/settings/voice" || /voice|speech|dictation|microphone|transcri/i.test(item.id))).toEqual([]);
    // Nor a keybinding for dictation: no default, no row, not even for one saved in keybindings.json,
    // and none to add (speech/no-dictation-default, speech/no-dictation-keybinding).
    expect(buildKeybindingCommandOptions([]).map(String)).not.toContain("composer.dictation");
    expect(buildKeybindingCommandOptions([]).length).toBeGreaterThan(10);
    const dictation = (rows: ReadonlyArray<{ readonly command: string }>) => rows.filter((row) => row.command === "composer.dictation");
    expect(mergeWithDefaultKeybindings([]).filter((binding) => String(binding.command) === "composer.dictation")).toEqual([]);
    const defaults = buildKeybindingRows(mergeWithDefaultKeybindings([]), "MacIntel");
    expect(defaults.length).toBeGreaterThan(10);
    expect(dictation(defaults)).toEqual([]);
    const saved = compileResolvedKeybindingsConfig([
      { key: "mod+alt+d", command: "composer.dictation" as never, when: "!terminalFocus" },
      { key: "mod+alt+j", command: "preview.toggle" },
    ]);
    expect(saved.map((binding) => String(binding.command))).toContain("composer.dictation");
    const withSaved = buildKeybindingRows(mergeWithDefaultKeybindings(saved), "MacIntel");
    expect(withSaved.some((row) => row.command === "preview.toggle" && row.key === "mod+alt+j")).toBe(true);
    expect(dictation(withSaved)).toEqual([]);
    expect(NodeFS.readdirSync(NodePath.join(SRC, "routes")).filter((name) => /voice|speech/i.test(name))).toEqual([]);
    const routeTree = NodePath.join(SRC, "routeTree.gen.ts");
    if (NodeFS.existsSync(routeTree)) expect(NodeFS.readFileSync(routeTree, "utf8")).not.toMatch(/settings[./]voice/);
  });

  it("renders no microphone, dictation or voice setup control, and never offers dictation", () => {
    let available: boolean | undefined;
    let label: string | null | undefined;
    function Composer() {
      const speech = useEnvironmentSpeechInput({ readDraft: () => ({ text: "draft" }), commitDraft: () => {} });
      available = speech.available;
      label = useDictationShortcut({ speech, disabled: false });
      return (
        <form>
          <ComposerSpeechRecordingPill state={speech.state} level={speech.level} onStart={() => void speech.start()} />
          <ComposerSpeechButton state={speech.state} onStart={() => void speech.start()} />
          <VoiceInputSetup open={speech.setup.open} onOpenChange={speech.setup.setOpen} />
          <PreviewAnnotationSpeech tabId="tab" />
        </form>
      );
    }
    expect(renderToStaticMarkup(<Composer />)).toBe("<form></form>");
    expect(available).toBe(false);
    expect(label).toBeNull();
    function Field() {
      const ref = useRef<HTMLTextAreaElement>(null);
      const speech = useTextFieldSpeech({ environmentId: "e", ownerKey: "k", text: "hi", textareaRef: ref, onTextChange: () => {} });
      return (
        <div>
          <TextFieldSpeechControls speech={speech} />
          <SpeechTextField environmentId="e" ownerKey="k" text="hi" textareaRef={ref} onTextChange={() => {}}>
            {(inner) => (inner.available || inner.setup.open ? <button type="button">mic</button> : null)}
          </SpeechTextField>
        </div>
      );
    }
    expect(renderToStaticMarkup(<Field />)).toBe("<div></div>");
  });

  it("submitting sends the draft as it is, and nothing while the field is disabled", () => {
    const sent: Array<string> = [];
    function Field(props: { readonly disabled: boolean }) {
      const ref = useRef<HTMLTextAreaElement>(null);
      const speech = useTextFieldSpeech({ environmentId: "e", ownerKey: "k", text: "the draft", textareaRef: ref, onTextChange: () => {}, disabled: props.disabled });
      speech.submitAfterDictation((text) => sent.push(text));
      expect(speech.blocksSubmission).toBe(false);
      expect(speech.freezesEditor).toBe(false);
      return null;
    }
    renderToStaticMarkup(<Field disabled={false} />);
    renderToStaticMarkup(<Field disabled />);
    expect(sent).toEqual(["the draft"]);
  });

  it("nothing in the web app imports upstream's speech code", () => {
    expect(NodeFS.existsSync(NodePath.join(SRC, "speech"))).toBe(false);
    const files = NodeFS.readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name));
    expect(files.length).toBeGreaterThan(200);
    const importsSpeech = files.filter((name) =>
      /from ["'](?:~\/speech\/|\.{1,2}\/(?:\.\.\/)*speech\/|[^"']*\/(?:ComposerSpeechButton|VoiceInput(?:Setup|Pill|ErrorPill)|PreviewAnnotationSpeech|VoiceSettingsPanel|CloudVoiceConfiguration|MicrophoneTest)["'])/.test(
        NodeFS.readFileSync(NodePath.join(SRC, name), "utf8"),
      ),
    );
    expect(importsSpeech).toEqual([]);
  });
});
