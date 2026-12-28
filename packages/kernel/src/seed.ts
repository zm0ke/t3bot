import type { T3BotStore } from "./db.ts";

/**
 * Seeds sample starter missions once on an empty database so first-time users
 * immediately see all card variants and interleaved timelines.
 */
export function seedSampleDataIfEmpty(store: T3BotStore): void {
  if (store.listMissions().length > 0) return;

  const t0 = Date.now() - 12 * 60 * 1000;
  const iso = (offsetMin: number) => new Date(t0 + offsetMin * 60 * 1000).toISOString();

  store.upsertMission({
    id: "m-scout-hotels",
    botId: "scout",
    title: "Compare weekend stays under €180/night",
    status: "idle",
    createdAt: iso(0),
    updatedAt: iso(3),
  });
  store.appendMessage("m-scout-hotels", "scout", {
    id: "msg-s1",
    sender: "user",
    text: "Find three calm weekend stays near the coast with a pool, under €180 a night.",
    createdAt: iso(0),
  });
  store.appendMessage("m-scout-hotels", "scout", {
    id: "msg-s2",
    sender: "bot",
    text: "Checked 12 public pages in read-only mode (no logins, no vault). Here are the three strongest fits.",
    createdAt: iso(1),
  });
  store.appendCard({
    id: "c-scout-choice",
    missionId: "m-scout-hotels",
    botId: "scout",
    kind: "choice",
    title: "Coastal weekend stays",
    createdAt: iso(2),
    options: [
      {
        id: "opt-solana",
        title: "Solana Suites",
        subtitle: "4-star · 4.8 (218 reviews)",
        recommended: true,
        reason: "Best price per night with heated pool and 48h free cancellation.",
        meta: [
          { label: "Rate", value: "€144/night" },
          { label: "Pool", value: "Outdoor heated" },
          { label: "Cancel", value: "Free until 48h" },
        ],
      },
      {
        id: "opt-oliva",
        title: "Casa Oliva",
        subtitle: "4-star · 4.7 (147 reviews)",
        meta: [
          { label: "Rate", value: "€162/night" },
          { label: "Pool", value: "Garden courtyard" },
          { label: "Cancel", value: "Free until 72h" },
        ],
      },
      {
        id: "opt-vista",
        title: "Vista Mar",
        subtitle: "4-star · 4.6 (309 reviews)",
        meta: [
          { label: "Rate", value: "€175/night" },
          { label: "Pool", value: "Rooftop infinity" },
          { label: "Cancel", value: "Non-refundable" },
        ],
      },
    ],
  });
  store.appendCard({
    id: "c-scout-info",
    missionId: "m-scout-hotels",
    botId: "scout",
    kind: "info",
    title: "How this was checked",
    summary: "All three listings meet the budget cap. Nothing was booked or shared externally.",
    facts: [
      { label: "Browser", value: "blood-browser (RO)" },
      { label: "Credentials", value: "None used" },
      { label: "Sources", value: "12 public pages" },
    ],
    createdAt: iso(3),
  });

  store.upsertMission({
    id: "m-operator-followup",
    botId: "operator",
    title: "Prepare launch feedback follow-up",
    status: "waiting_approval",
    createdAt: iso(4),
    updatedAt: iso(7),
  });
  store.appendMessage("m-operator-followup", "operator", {
    id: "msg-o1",
    sender: "bot",
    text: "I drafted a short thank-you note and paused before sending. Review it below or edit the wording directly.",
    createdAt: iso(5),
  });
  store.appendCard({
    id: "c-operator-draft",
    missionId: "m-operator-followup",
    botId: "operator",
    kind: "draft",
    channel: "email",
    title: "Thank-you follow-up",
    recipient: "beta-group@example.org",
    subject: "Thanks for testing t3bot",
    body: "Hi everyone — thanks for the notes on the first t3bot preview. We prioritized the top UX improvements and will share the next update shortly.",
    actions: [{ id: "queue_send", label: "Request send approval", style: "primary" }],
    createdAt: iso(6),
  });
  store.appendCard({
    id: "c-operator-progress",
    missionId: "m-operator-followup",
    botId: "operator",
    kind: "progress",
    title: "Mission steps",
    steps: [
      { id: "s1", label: "Collect feedback notes", status: "done" },
      { id: "s2", label: "Draft concise reply", status: "done" },
      { id: "s3", label: "Await single-use approval", status: "active" },
      { id: "s4", label: "Send message", status: "pending" },
    ],
    createdAt: iso(7),
  });

  store.upsertMission({
    id: "m-runner-portal",
    botId: "runner",
    title: "Update vendor billing address",
    status: "waiting_input",
    createdAt: iso(8),
    updatedAt: iso(11),
  });
  store.appendMessage("m-runner-portal", "runner", {
    id: "msg-r1",
    sender: "bot",
    text: "The billing portal asked for a 2FA code inside my isolated browser. Take over briefly, then hand control back.",
    createdAt: iso(9),
  });
  store.appendCard({
    id: "c-runner-screen",
    missionId: "m-runner-portal",
    botId: "runner",
    kind: "live_screen",
    title: "Vendor billing portal — 2FA checkpoint",
    driver: "chromium-novnc",
    streamUrl: "#novnc-takeover",
    requiresHumanTakeover: true,
    reason: "Waiting for one-time 2FA code inside isolated container. Passwords never leave the browser.",
    createdAt: iso(10),
  });
  store.appendCard({
    id: "c-runner-link",
    missionId: "m-runner-portal",
    botId: "runner",
    kind: "link",
    title: "Deep dev controls",
    label: "Open in T3 Code",
    url: "http://127.0.0.1:3773",
    target: "t3code",
    createdAt: iso(11),
  });
}
