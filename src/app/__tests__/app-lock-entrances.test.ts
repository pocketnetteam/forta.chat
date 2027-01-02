import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Links, shares, tapped notifications and the search shortcut are ways into a
 * chat that do not go through the screen, so the lock screen does not stop
 * them: App.vue has to. It wires the real stores and the router, so this is
 * checked on the source.
 */
const src = readFileSync(resolve(__dirname, "../App.vue"), "utf8").replace(/\r\n/g, "\n");
const script = src.slice(src.indexOf("<script"), src.indexOf("</script>"));

/** `const name = (…) => { … };` at the top level of the script. */
function bodyOf(name: string): string {
  const start = script.indexOf(`\nconst ${name} = `);
  expect(start, name).toBeGreaterThan(-1);
  return script.slice(start, script.indexOf("\n};", start));
}

/** What leads into a chat, or tells something about one. */
const OPENS_A_CHAT = /setActiveRoom\(|router\.(?:push|replace)\((?!\{ name: "RegisterPage" \}\))|getOrCreateRoom\(|initExternalShare\(|pendingJoinRoomId\.value = roomId|showQuickSearch\.value = !/;

describe("ways into a chat past the screen", () => {
  it("are closed until the account is ready and the app is unlocked", () => {
    expect(script).toContain(
      "const canOpenChats = () => authStore.isAuthenticated && authStore.matrixReady && !appLocked.value;",
    );
  });

  it.each(["processJoinRoom", "processPushOpenRoom", "processExternalShare"])(
    "%s asks first",
    (name) => {
      const body = bodyOf(name);
      const asks = body.indexOf("canOpenChats()");
      expect(asks).toBeGreaterThan(-1);
      expect(body.search(OPENS_A_CHAT)).toBeGreaterThan(asks);
    },
  );

  it("keep what came while the app was locked", () => {
    expect(bodyOf("processPushOpenRoom")).toMatch(
      /if \(!canOpenChats\(\)\) \{[^}]*localStorage\.setItem\("bastyon-chat-push-room", roomId\);\s*pushRoomTappedAt = tappedAt;\s*return;/,
    );
    expect(bodyOf("processExternalShare")).toMatch(/if \(!canOpenChats\(\)\) \{\s*saveShareData\(shareData\);\s*return;/);
    // The room of a tapped notification is removed only when it is opened.
    const pending = bodyOf("processPendingPushRoom");
    expect(pending.indexOf("!canOpenChats()")).toBeLessThan(pending.indexOf("localStorage.removeItem"));
  });

  it("end in silence for a chat of an account that the PIN has not opened", () => {
    const body = bodyOf("processPushOpenRoom");
    expect(body).toMatch(
      // What the phone has stored counts too: while the first sync runs, `rooms` has only the newest chats.
      /currentVault\(\)\?\.scope === "account"\s*&& !\[\.\.\.lists\.sortedRooms, \.\.\.chatStore\.rooms\]\.some\(\(r\) => r\.id === roomId\);\s*if \(isElsewhere\) return;/,
    );
    expect(body.indexOf("if (isElsewhere) return;")).toBeLessThan(body.indexOf("else openChat();"));
  });

  it("lead to a hidden chat through the PIN, one entry for the lock and the chat", () => {
    const body = bodyOf("processPushOpenRoom");
    expect(body).toContain("if (isHiddenChat(roomId)) void openHiddenFolder(openChat, { since: tappedAt });");
    // Only a PIN entered after the tap counts: now, or before the page had started.
    expect(script).toContain("const processPushOpenRoom = (roomId: string, tappedAt = performance.now()) => {");
    expect(bodyOf("processPendingPushRoom")).toContain("processPushOpenRoom(roomId, pushRoomTappedAt);");
    expect(script).toContain("processPushOpenRoom(roomId, performance.now() - (e.detail.isFromStart ? START_MS : 0));");
  });

  it("open a stored chat without waiting for the server, a hidden one too", () => {
    const body = bodyOf("processPushOpenRoom");
    expect(body).toContain("get sortedRooms() { return [...chatStore.sortedRooms, ...chatStore.hiddenRooms]; },");
    expect(body).toContain("openWhenListed(lists, roomId, navigateToChat);");
  });

  it("make the QR screens wait, which take codes and links to people", () => {
    expect(script).toMatch(/const qrConnect = useQrConnectStore\(\);\n\/\/ [^\n]*\nqrConnect\.waitWhile\(\(\) => appLocked\.value\);/);
  });

  it("go on when the app is unlocked", () => {
    expect(script).toMatch(/watch\(\s*\(\) => authStore\.matrixReady && !appLocked\.value,/);
  });

  it("include the search shortcut", () => {
    const body = bodyOf("handleGlobalKeydown");
    expect(body.search(OPENS_A_CHAT)).toBeGreaterThan(body.indexOf("if (appLocked.value) return;"));
    expect(body).toContain("if (appLocked.value) return;");
  });

  it("are all known here: nothing else in App.vue opens a chat", () => {
    const known = ["processJoinRoom", "processPushOpenRoom", "processExternalShare", "handleGlobalKeydown"];
    // Its preview is only there after processJoinRoom has asked.
    const afterTheQuestion = ["confirmJoinRoom"];
    let rest = script;
    for (const name of [...known, ...afterTheQuestion]) rest = rest.replace(bodyOf(name), "");
    expect(rest.match(new RegExp(OPENS_A_CHAT, "g")) ?? []).toEqual([]);
  });
});
