// blacksand (lib/rules.mjs speech/*): T3 Code (blacksand) has no dictation. Upstream's
// speech hooks and controls are deleted; the composer, comment fields and preview
// annotations import these instead. Nothing here records, uploads or downloads
// anything: dictation is never available, so no microphone control or setup
// dialog renders, and submitting sends the draft as it is.
import { useCallback, useMemo, useRef, type ReactNode, type RefObject } from "react";

// Upstream's VoiceInputState, written out: this file imports nothing of upstream's speech.
type VoiceInputState = {
  readonly phase: "idle" | "preparing" | "recording" | "transcribing" | "post-processing" | "error";
  readonly error: string | null;
  readonly errorAction: "retry" | "settings" | null;
};
const IDLE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const nothing = () => {};
const nothingAsync = async () => {};

/** What upstream's speech hook returns, with dictation never available. */
function useNoSpeech(input: { readonly disabled?: boolean | undefined; readonly readDraft: () => { readonly text: string } }) {
  const latest = useRef(input);
  latest.current = input;
  // As upstream does when nothing is being dictated: submit the draft now, unless the field is disabled.
  const submitAfterDictation = useCallback((submit: (text: string) => void) => {
    if (latest.current.disabled) return;
    submit(latest.current.readDraft().text);
  }, []);
  return useMemo(
    () => ({
      available: false as boolean,
      status: null,
      transcriptionEnvironmentId: null,
      transcriptionEnvironmentLabel: null,
      setup: {
        open: false as boolean,
        step: 0,
        model: null,
        language: null,
        downloading: false as boolean,
        error: null as string | null,
        setOpen: nothing as (open: boolean) => void,
        retryCatalog: null as (() => void) | null,
        download: nothingAsync,
        cancelDownload: nothingAsync,
        startRecording: nothingAsync,
      },
      state: IDLE,
      preview: null as { readonly committed: string; readonly tentative: string } | null,
      level: 0,
      recordingStartedAt: null as number | null,
      preparing: false as boolean,
      blocksSubmission: false as boolean,
      freezesEditor: false as boolean,
      start: nothingAsync,
      submitAfterDictation,
      stop: nothingAsync,
      cancel: nothing,
      skipPostProcessing: nothing,
    }),
    [submitAfterDictation],
  );
}

export function useEnvironmentSpeechInput(input: {
  readonly disabled?: boolean | undefined;
  readonly readDraft: () => { readonly text: string };
  readonly commitDraft: (text: string, selection: { readonly start: number; readonly end: number }) => void;
  readonly persistentDraft?: { readonly commitStoredText?: (text: string) => void; readonly [key: string]: unknown } | undefined;
  readonly [key: string]: unknown;
}) {
  return useNoSpeech(input);
}

export function useDictationShortcut(_input: { readonly [key: string]: unknown }): string | null {
  return null;
}

export function useDictationSubmissionShortcut(_input: {
  readonly enabled: boolean;
  readonly formRef: RefObject<HTMLFormElement | null>;
  onKeyDown(event: KeyboardEvent): void;
}) {}

export function useTextFieldSpeech(input: {
  readonly environmentId: string;
  readonly projectId?: string | null | undefined;
  readonly ownerKey: string;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onTextChange: (text: string) => void;
  readonly disabled?: boolean | undefined;
}) {
  const speech = useNoSpeech({
    disabled: input.disabled,
    readDraft: () => ({ text: input.textareaRef.current?.value ?? input.text }),
  });
  return { ...speech, shortcutLabel: null as string | null };
}

export type TextFieldSpeech = ReturnType<typeof useTextFieldSpeech>;

export function SpeechTextField({
  children,
  ...input
}: Parameters<typeof useTextFieldSpeech>[0] & { children: (speech: TextFieldSpeech) => ReactNode }) {
  return children(useTextFieldSpeech(input));
}

export function TextFieldSpeechControls(_props: { readonly speech: TextFieldSpeech; readonly disabled?: boolean }) {
  return null;
}

export function ComposerSpeechButton(_props: { readonly [key: string]: unknown }) {
  return null;
}

export function ComposerSpeechRecordingPill(_props: { readonly [key: string]: unknown }) {
  return null;
}

export function VoiceInputSetup(_props: { readonly [key: string]: unknown }) {
  return null;
}

export function PreviewAnnotationSpeech(_props: { readonly [key: string]: unknown }) {
  return null;
}

/** Upstream's banner for a dictation running off screen: there is never one. */
export function GlobalVoiceInputIndicator(_props: { readonly hidden?: boolean }) {
  return null;
}
