import type { Schemas } from "../api/client.ts";
import type { Finding } from "./draft.ts";

type Match = Schemas["ProductMatch"];

/** A raw import keeps its ingredient lines and ordered steps until conversion. */
export function EditorAdd(props: {
  readonly rawIngredients: readonly string[] | undefined;
  readonly matches: readonly Match[];
  readonly onAddStep: () => void;
  readonly onSearch: (q: string) => void;
  readonly onAddIngredient: (match: Match) => void;
}) {
  const { rawIngredients, matches, onAddStep, onSearch, onAddIngredient } = props;
  const step = (
    <button type="button" onClick={onAddStep}>
      Add a step
    </button>
  );
  if (rawIngredients) {
    return (
      <>
        <h2>Imported ingredients</h2>
        <ul>
          {rawIngredients.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
        <p>Convert this recipe to edit ingredients, change connections or extract a sub-recipe.</p>
        {step}
      </>
    );
  }
  return (
    <div className="editor-add">
      {step}
      <label>
        {"New ingredient"}
        <input
          type="text"
          onChange={(event) => {
            onSearch(event.target.value);
          }}
        />
      </label>
      {matches.map((match) => (
        <button
          key={match.id}
          type="button"
          onClick={() => {
            onAddIngredient(match);
          }}
        >
          {`Add ${match.name}`}
        </button>
      ))}
    </div>
  );
}

/** The name and button for moving the ticked nodes into a new recipe. */
export function EditorExtract(props: {
  readonly name: string;
  readonly disabled: boolean;
  readonly onName: (name: string) => void;
  readonly onExtract: () => void;
}) {
  const { name, disabled, onName, onExtract } = props;
  return (
    <div className="editor-extract">
      <label>
        {"Name of the new recipe"}
        <input
          type="text"
          value={name}
          onChange={(event) => {
            onName(event.target.value);
          }}
        />
      </label>
      <button type="button" disabled={disabled} onClick={onExtract}>
        Extract
      </button>
    </div>
  );
}

/** The recipe's open issues and the findings that aren't about one node, or nothing when both are empty. */
export function EditorProblems(props: { readonly problems: readonly string[]; readonly findings: readonly Finding[] }) {
  const { problems, findings } = props;
  if (problems.length === 0 && findings.length === 0) return null;
  return (
    <section aria-label="Problems">
      <h2>Problems</h2>
      <ul>
        {problems.map((issue) => (
          <li key={issue}>{issue}</li>
        ))}
        {findings.map((finding) => (
          <li key={`${finding.rule}:${finding.at}:${finding.message}`}>{finding.message}</li>
        ))}
      </ul>
    </section>
  );
}
