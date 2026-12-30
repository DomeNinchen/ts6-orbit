/** Runs the steps one after another. One that fails is logged with its name and does not keep the rest from running; true when none did. */
export async function runSteps(label: string, steps: Record<string, () => unknown>): Promise<boolean> {
  let ok = true;
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (err) {
      ok = false;
      console.error(`${label}: ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return ok;
}
