// Inside Microsoft Teams the app runs in a tab. The package built by `npm run teams`
// opens it with ?host=teams.
export const inTeams = new URLSearchParams(location.search).get("host") === "teams";

const teams = inTeams
  ? import("@microsoft/teams-js").then(async ({ app }) => {
      await app.initialize();
      app.notifySuccess();
      return app;
    })
  : null;

// The app still works if Teams does not answer; only opening links needs it.
teams?.catch((error) => console.warn("Teams did not start:", error));

/** Provider sign-in pages refuse to load inside a tab, so they open in the browser. */
export async function openFromTeams(url: string) {
  await (await teams!).openLink(url);
}
