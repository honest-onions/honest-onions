import { groceryExchange } from "../src/grocery-exchange.ts";

export function refusedPut(index: number) {
  return {
    type: "https://honestonions.org/problems/validation-failed",
    status: 422,
    title: "Private server message",
    instance: "urn:uuid:00000000-0000-4000-8000-000000000001",
    errors: [{ code: "custom", pointer: `/body/ops/${index}/fields` }],
  };
}

export function refusePut(index: number) {
  const problem = refusedPut(index);
  return groceryExchange(() =>
    Promise.resolve({ status: problem.status, text: () => Promise.resolve(JSON.stringify(problem)) }),
  );
}
