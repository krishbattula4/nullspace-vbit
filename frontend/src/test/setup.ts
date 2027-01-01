import "fake-indexeddb/auto";

// Testing Library defaults asyncUtilTimeout to 1000 ms, which can time out
// under parallel worker or crypto CPU contention. Raise it to 5000 ms only in
// jsdom environments so the 35 node-environment test files never load RTL.
if (typeof window !== "undefined") {
  const { configure } = await import("@testing-library/react");
  configure({ asyncUtilTimeout: 5_000 });
}
