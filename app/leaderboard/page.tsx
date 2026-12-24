import LeaderboardClient from "./LeaderboardClient";

// Server wrapper: hint the browser to start fetching the default leaderboard window while the
// page HTML, JS and CSS are still downloading, instead of waiting for hydration.
// The client component still performs its own fetch, so dynamic behavior is unchanged.
// crossOrigin "use-credentials" matches fetch()'s default credentials mode ("same-origin"),
// which lets the browser reuse the preloaded response for the same-origin request.
export default function LeaderboardPage() {
  return (
    <>
      <link
        rel="preload"
        href="/api/leaderboard?window=90d"
        as="fetch"
        crossOrigin="use-credentials"
      />
      <LeaderboardClient />
    </>
  );
}
