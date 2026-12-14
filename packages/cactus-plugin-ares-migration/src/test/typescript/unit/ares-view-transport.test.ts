import {
  AresMigrationRun,
  AresRunOptions,
  InMemoryViewTransport,
  RunLog,
  SignedView,
  signDigestHex,
  judgeBlame,
  viewHeaderDigest,
  viewOpeningDigest,
  viewEntriesRoot,
} from "../../../main/typescript/index";
import {
  ByzantineReader,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const memberIds = ["A", "B", "C", "D"];

function scenario(budgets?: { portCallMs: number; roundMs: number }) {
  const proposal = { memberIds, quorumSize: 3, budgets };
  const fixture = makeCommittee(proposal);
  const config = makeConfig(proposal);
  seedPublicState(fixture.ledger, { k1: "one", k2: "two" });
  const transport = new InMemoryViewTransport();
  const log = new RunLog(fixture.pubKeyring, config);
  const execute = (options?: Partial<AresRunOptions>) =>
    new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      viewTransport: transport,
      runLog: log,
      ...options,
    }).execute();
  return { fixture, config, log, transport, execute };
}

describe("closed-header retrieval over in-process mailboxes", () => {
  test("a reference opening authenticates the pointer, not the private plaintext", async () => {
    const proposal = {
      memberIds: ["A"],
      quorumSize: 1,
      application: { contracts: ["source"], domains: ["private", "public"] },
      referencePolicy: { private: "referenced" as const },
      scope: ["private/k", "public/k"],
    };
    const fixture = makeCommittee(proposal);
    seedPublicState(fixture.ledger, {
      "private/k": "secret",
      "public/k": "public",
    });
    const config = makeConfig(proposal);
    const { evidence } = await new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    }).execute();
    expect(evidence.acceptedViews).toHaveLength(1);
    const [{ view }] = evidence.viewOpenings;
    expect(
      view.entries.find((entry) => entry.key === "private/k"),
    ).toMatchObject({
      kind: "reference",
      pointer: expect.any(String),
    });
    expect(JSON.stringify(view.entries)).not.toContain("secret");
    expect(view.header.viewRoot).toBe(viewEntriesRoot(view.entries));
    expect(view.header.openingDigest).toBe(viewOpeningDigest(view.entries));
  });

  test("every invitee gets the whole view; wrong headers and non-openings cannot win peer fallback", async () => {
    const { transport, execute } = scenario();
    const sends = jest.spyOn(transport, "sendView");
    const read = transport.requestView.bind(transport);
    const holders: string[] = [];
    let another: SignedView | undefined;
    const requests = jest
      .spyOn(transport, "requestView")
      .mockImplementation(async (holder, digest, ms) => {
        const view = await read(holder, digest, ms);
        if (view?.header.readerId === "A") {
          another = view;
        }
        if (view?.header.readerId !== "B") {
          return view;
        }
        holders.push(holder);
        switch (holder) {
          case "B":
            return null;
          case "A":
            return another ?? null; // authentic, but not the closed B header
          case "C":
            return { ...view, entries: [] }; // B header, wrong content
          default:
            return view;
        }
      });
    const outcome = await execute({
      rounds: { configEndorsers: ["A", "B", "C"] },
    });
    expect(
      sends.mock.calls.map(([to, view]) => [view.header.readerId, to]),
    ).toEqual(
      ["A", "B", "C"].flatMap((from) => memberIds.map((to) => [from, to])),
    );
    expect(
      sends.mock.calls.every(([, view]) => view.entries.length === 2),
    ).toBe(true);
    expect(holders).toEqual(["B", "A", "C", "D"]);
    expect(requests.mock.calls.every(([, , ms]) => ms > 0)).toBe(true);
    expect(
      outcome.evidence.acceptedViews.map((v) => v.header.readerId),
    ).toEqual(["A", "B", "C"]);
    expect(outcome.evidence.viewHeaders.every((h) => !("entries" in h))).toBe(
      true,
    );
    expect(
      outcome.evidence.viewOpenings.map((o) => [
        o.view.header.readerId,
        o.holderId,
      ]),
    ).toEqual([
      ["A", "A"],
      ["B", "D"],
      ["C", "C"],
    ]);
  });

  test("a retrieved opening with invalid source proofs is rejected, not merged", async () => {
    const { fixture, execute } = scenario();
    const members = fixture.members.map((member) =>
      member.memberId !== "B"
        ? member
        : {
            ...member,
            reader: new ByzantineReader(member.reader, (view) => {
              const entries = view.entries.map((entry) => ({
                ...entry,
                proof: { ...entry.proof, path: [] },
              }));
              const header = {
                ...view.header,
                openingDigest: viewOpeningDigest(entries),
              };
              return {
                entries,
                header,
                signature: signDigestHex(
                  viewHeaderDigest(header),
                  member.keyPair.privateKey,
                ),
              };
            }),
          },
    );
    const { evidence } = await execute({ members });
    expect(
      evidence.viewOpenings.map(({ view }) => view.header.readerId),
    ).toContain("B");
    expect(evidence.rejectedViews).toContainEqual(
      expect.objectContaining({ reason: "merkle-proof-failure" }),
    );
    expect(evidence.acceptedViews.map((view) => view.header.readerId)).toEqual([
      "A",
      "C",
      "D",
    ]);
  });

  test("substituting proof bytes under an honest content root does not implicate the publisher", async () => {
    const { fixture, execute, transport } = scenario();
    const read = transport.requestView.bind(transport);
    const substituted: SignedView[] = [];
    jest.spyOn(transport, "requestView").mockImplementation(async (...args) => {
      const view = await read(...args);
      if (!view) return null;
      const entries = view.entries.map((entry) => ({
        ...entry,
        proof: { ...entry.proof, path: [] },
      }));
      const corrupt = { ...view, entries };
      substituted.push(corrupt);
      return corrupt;
    });
    const outcome = await execute();
    expect(substituted).toHaveLength(memberIds.length);
    for (const { header, entries } of substituted) {
      expect(viewEntriesRoot(entries)).toBe(header.viewRoot);
      expect(viewOpeningDigest(entries)).not.toBe(header.openingDigest);
    }
    expect(outcome).toMatchObject({
      status: "aborted",
      reason: "view-unavailable",
      members: ["A"],
    });
    expect(outcome.evidence.viewOpenings).toEqual([]);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring)).toEqual(new Set());
  });

  test("a hanging publisher costs one call; a hanging peer costs only the remaining round, and the abort names the publisher", async () => {
    jest.useFakeTimers();
    try {
      const { transport, execute } = scenario({
        portCallMs: 100,
        roundMs: 150,
      });
      const read = transport.requestView.bind(transport);
      const attempts: [string, number][] = [];
      jest
        .spyOn(transport, "requestView")
        .mockImplementation(async (holder, digest, ms) => {
          const view = await read(holder, digest, ms);
          if (view?.header.readerId !== "B") return view;
          attempts.push([holder, ms]);
          return new Promise<never>(() => undefined);
        });
      const result = execute();
      await jest.advanceTimersByTimeAsync(151);
      const outcome = await result;
      expect(attempts).toEqual([
        ["B", 100],
        ["A", 50],
      ]);
      expect(outcome).toMatchObject({
        status: "aborted",
        reason: "view-unavailable",
        members: ["B"],
      });
      expect(
        outcome.evidence.viewOpenings.map((o) => o.view.header.readerId),
      ).toEqual(["A"]);
      const listed = outcome.evidence.viewHeaders.find(
        ({ header }) => header.readerId === "B",
      );
      expect(outcome.evidence.viewClosure?.headerDigests).toContain(
        listed && viewHeaderDigest(listed.header),
      );
      expect(outcome.evidence.protocolRecords).toContainEqual(
        expect.objectContaining({
          kind: "abort",
          cause: "view-unavailable",
          waitedFor: ["B"],
        }),
      );
      expect(outcome.evidence.consolidatedView).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a header arriving after the leader closed the round cannot enter V* even when its whole view is available", async () => {
    jest.useFakeTimers();
    try {
      const { fixture, config, log, transport, execute } = scenario({
        portCallMs: 100,
        roundMs: 1_000,
      });
      const member = fixture.members[3];
      const late = await member.reader.extractView(config);
      for (const to of memberIds) await transport.sendView(to, late, 100);
      const members = fixture.members.map((m) =>
        m !== member
          ? m
          : {
              ...m,
              reader: {
                readerId: m.memberId,
                sourceLedgerId: config.sourceLedgerId,
                extractView: () => new Promise<never>(() => undefined),
              },
            },
      );
      const run = execute({
        members,
        observer(event) {
          if (event.type === "phase-finished" && event.phase === "extraction") {
            expect(log.publishHeader(late)).toEqual({ outcome: "late" });
          }
        },
      });
      await jest.advanceTimersByTimeAsync(101);
      const { evidence } = await run;
      const lateDigest = viewHeaderDigest(late.header);
      expect(
        evidence.viewHeaders.map((v) => viewHeaderDigest(v.header)),
      ).toContain(lateDigest);
      expect(evidence.viewClosure?.headerDigests).not.toContain(lateDigest);
      expect(evidence.viewOpenings.map((o) => o.headerDigest)).not.toContain(
        lateDigest,
      );
      expect(evidence.acceptedViews.map((v) => v.header.readerId)).toEqual([
        "A",
        "B",
        "C",
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("garbled content is not called an opening even for an authenticated header of the wrong height", async () => {
    const { fixture, execute, transport } = scenario();
    const members = fixture.members.map((member) =>
      member.memberId !== "A"
        ? member
        : {
            ...member,
            reader: new ByzantineReader(member.reader, (view) => {
              const header = { ...view.header, height: view.header.height + 1 };
              return {
                ...view,
                header,
                signature: signDigestHex(
                  viewHeaderDigest(header),
                  member.keyPair.privateKey,
                ),
              };
            }),
          },
    );
    const read = transport.requestView.bind(transport);
    jest.spyOn(transport, "requestView").mockImplementation(async (...args) => {
      const view = await read(...args);
      return view && { ...view, entries: [] };
    });
    const outcome = await execute({ members });
    expect(outcome).toMatchObject({
      status: "aborted",
      reason: "view-unavailable",
      members: ["A"],
    });
    expect(outcome.evidence.viewOpenings).toEqual([]);
    expect(outcome.evidence.rejectedViews).toEqual([]);
  });
});
