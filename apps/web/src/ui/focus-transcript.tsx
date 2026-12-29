import { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";

export type Transcript = {
  readonly id: number;
  readonly screen: symbol | undefined;
  readonly prompt: number | undefined;
  readonly text: string;
};

type Receiver = {
  screen: symbol;
  prompt: number | undefined;
  receive: (event: Transcript, command: Command | undefined) => void;
};

/** A local recognition source. Capture identifies the screen before delivery can be delayed. */
export function createFocusInput() {
  let issued = 0;
  let delivered = 0;
  let handled: number | undefined;
  let active: Receiver | undefined;

  const capture = (text: string): Transcript => ({
    id: ++issued,
    screen: active?.screen,
    prompt: active?.prompt,
    text,
  });

  const send = (event: Transcript) => {
    if (active === undefined || event.screen !== active.screen) return;
    if (event.id <= delivered || event.id > issued) return;
    // Even an ignored answer supersedes older deliveries without taking over the prompt.
    delivered = event.id;
    // Only answer the prompt visible at capture, even if a replacement was
    // received but React has yet to commit it to the screen.
    if (event.prompt !== active.prompt) return;
    if (event.prompt !== undefined && event.prompt !== handled) return;
    const command = commandOf(event.text);
    if (typeof command === "number" && event.prompt === undefined) return;
    handled = event.id;
    active.receive(event, command);
  };

  return {
    capture,
    send,
    connect(receiver: Receiver) {
      active = receiver;
      return () => {
        if (active === receiver) active = undefined;
      };
    },
    claim(event: Transcript) {
      if (active === undefined || active.screen !== event.screen || handled !== event.id) {
        return false;
      }
      // Also discard recognitions already captured before the action or cancellation.
      delivered = issued;
      handled = undefined;
      active = undefined;
      return true;
    },
  };
}

type Input = ReturnType<typeof createFocusInput>;

/** Focus mode receives simulated recognition only when a provider supplies it. */
export const FocusInput = createContext<Input | null>(null);

type Target = {
  node: string;
  text: string;
  run: () => void;
};

type Props = {
  scope: string;
  saving: boolean;
  current: Target | undefined;
  starts: readonly Target[];
  stops: readonly Target[];
};

type Command = "next" | "start" | "stop" | "start-current" | "stop-current" | "cancel" | number;

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function commandOf(text: string): Command | undefined {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[.!?]$/u, "");
  switch (normalized) {
    case "next":
    case "next step":
      return "next";
    case "start timer":
    case "start the timer":
      return "start";
    case "stop timer":
    case "stop the timer":
      return "stop";
    case "start current timer":
      return "start-current";
    case "stop current timer":
      return "stop-current";
    case "cancel":
      return "cancel";
    default: {
      if (!normalized.startsWith("timer ")) return undefined;
      const choice = normalized.slice("timer ".length);
      if (/^[1-9][0-9]*$/u.test(choice)) return Number(choice);
      const index = numbers.indexOf(choice);
      return index === -1 ? undefined : index + 1;
    }
  }
}

type Prompt = {
  event: Transcript;
  kind: "start" | "stop";
};

type Feedback = {
  message: string;
  prompt?: Prompt;
};

/** Resolve recognition against the controls available on the committed Cook screen. */
export function FocusTranscript({ scope, saving, current, starts, stops }: Props) {
  const input = useContext(FocusInput);
  const order = JSON.stringify([starts.map((target) => target.node), stops.map((target) => target.node)]);
  const [visit, setVisit] = useState(0);
  // The source needs to match screens, but the scope contains private Cook and step ids.
  const screen = useMemo(() => Symbol(), [input, scope, saving, order, visit]);
  const [feedback, setFeedback] = useState<Feedback>();
  const prompt = feedback?.prompt?.event.screen === screen ? feedback.prompt : undefined;
  const choices = prompt?.kind === "start" ? starts : stops;
  const action = prompt?.kind === "start" ? "Start timer" : "Stop timer";

  const perform = (event: Transcript, target: Target, action: string) => {
    if (saving || input === null || !input.claim(event)) return;
    setFeedback({ message: `Heard “${event.text}”. ${action} — ${target.text}` });
    target.run();
  };

  const cancel = (event: Transcript) => {
    if (input === null || !input.claim(event)) return;
    setFeedback({ message: "Command cancelled." });
  };

  // Refresh the callbacks after every commit without changing the screen on clock ticks.
  useLayoutEffect(() => {
    if (input === null) return;

    const receiver: Receiver = {
      screen,
      prompt: prompt?.event.id,
      receive(event, command) {
        const heard = `Heard “${event.text}”.`;

        if (command === "cancel") {
          cancel(event);
          return;
        }

        if (typeof command === "number" || command === undefined) {
          if (prompt === undefined) {
            setFeedback({ message: `${heard} Say next step, start timer, or stop timer.` });
            return;
          }
          const target = command === undefined ? undefined : choices[command - 1];
          if (target === undefined) {
            setFeedback({
              message: `${heard} Choose a timer from 1 to ${choices.length}.`,
              prompt: { event, kind: prompt.kind },
            });
          } else {
            perform(event, target, action);
          }
          return;
        }

        if (command === "next") {
          if (current === undefined) {
            setFeedback({ message: `${heard} No current step.` });
          } else {
            perform(event, current, "Next step");
          }
          return;
        }

        const kind = command === "start" || command === "start-current" ? "start" : "stop";
        const candidates = kind === "start" ? starts : stops;
        const targets =
          command === "start-current" || command === "stop-current"
            ? candidates.filter((target) => target.node === current?.node)
            : candidates;
        const first = targets[0];

        if (first === undefined) {
          setFeedback({ message: `${heard} No matching timer.` });
        } else if (targets.length === 1) {
          perform(event, first, kind === "start" ? "Start timer" : "Stop timer");
        } else {
          setFeedback({ message: heard, prompt: { event, kind } });
        }
      },
    };
    const disconnect = !saving && document.visibilityState === "visible" ? input.connect(receiver) : undefined;

    // Opening a step video can hide the Cook. Stop accepting commands immediately,
    // and give the returning tab a fresh screen even if React batches both changes.
    const visibilityChanged = () => {
      disconnect?.();
      setFeedback(undefined);
      setVisit((previous) => previous + 1);
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      disconnect?.();
    };
  });

  if (input === null || feedback === undefined) return null;
  if (feedback.prompt !== undefined && prompt === undefined) return null;

  return (
    <section aria-label="Voice commands">
      <p role="status">{feedback.message}</p>
      {prompt === undefined ? null : (
        <fieldset disabled={saving}>
          <legend>Which timer?</legend>
          <p>Say “timer one” for the first timer, “timer two” for the second, or “cancel”.</p>
          {choices.map((target, index) => (
            <button
              type="button"
              key={target.node}
              onClick={() => {
                perform(prompt.event, target, action);
              }}
            >
              {index + 1}. {action} — {target.text} ({target.node})
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              cancel(prompt.event);
            }}
          >
            Cancel
          </button>
        </fieldset>
      )}
    </section>
  );
}
