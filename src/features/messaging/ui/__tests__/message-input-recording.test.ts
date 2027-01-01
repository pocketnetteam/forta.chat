// @vitest-environment happy-dom
/** The microphone is on only while a button of the composer can stop it. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAppLocked } from "@/shared/lib/app-lock";
import { stubRecording } from "../../model/__tests__/recording-test-stubs";
import { mountComposer, recordHandsFree, settle, type ComposerHarness } from "./composer-test-helpers";

const ANNA = "!anna:server";

const fakes = vi.hoisted(() => {
  const sendAudio = vi.fn(async (_file: File, _options?: { roomId?: string }) => true);
  const others = ["sendMessage", "sendImage", "sendFile", "sendVideoCircle", "sendPoll", "sendReply", "sendForward",
    "forwardMessages", "editMessage", "setTyping", "sendGif", "sendRemoteImage"];
  return { sendAudio, senders: { sendAudio, ...Object.fromEntries(others.map((name) => [name, vi.fn()])) } };
});
const { sendAudio } = fakes;

vi.mock("../../model/use-messages", () => ({ useMessages: () => fakes.senders }));
vi.mock("../../model/use-audio-playback", () => ({ interruptVoicePlayback: vi.fn() }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    isReady: () => true, getUserId: () => "@me:server", getRoom: () => null, getRooms: () => [],
    getRoomAccountData: () => null, getIgnoredMatrixUserIds: () => [], matrixId: (id: string) => id, isMe: () => false,
  }),
  MatrixClientService: vi.fn(),
  resetMatrixClientService: vi.fn(),
}));
vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(async () => {}), getCachedRooms: vi.fn(async () => []), cacheMessages: vi.fn(async () => {}),
  getCachedMessages: vi.fn(async () => []), getCacheTimestamp: vi.fn(async () => null),
}));
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }),
  tRaw: (key: string) => key,
}));

let chat: ComposerHarness;
let device: ReturnType<typeof stubRecording>;
const sendButton = () => chat.wrapper.find('button[title="Send"]');

beforeEach(async () => {
  for (const level of ["info", "warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  localStorage.clear();
  sendAudio.mockClear();
  device = stubRecording();
  chat = mountComposer({ [ANNA]: "Anna" });
  await chat.open(ANNA);
});
afterEach(() => {
  chat.wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("leaving the chat ends a hands-free recording", async () => {
  await recordHandsFree(chat, device.isMicrophoneOn);
  await chat.open(null);
  expect(device.isMicrophoneOn()).toBe(false);
  expect(sendAudio).not.toHaveBeenCalled();
});

it("the PIN lock ends a recording, since nothing behind it could: it waits in the preview", async () => {
  await recordHandsFree(chat, device.isMicrophoneOn);
  setAppLocked(true);
  await vi.waitFor(() => expect(device.isMicrophoneOn()).toBe(false));
  await settle();
  setAppLocked(false);
  expect(sendAudio).not.toHaveBeenCalled();
  const buttons = chat.wrapper.findAll("button"); // throw away, listen, send
  await buttons[buttons.length - 1].trigger("click");
  await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledOnce());
});

it("a recording that was sent arrives although the chat is left at once", async () => {
  await recordHandsFree(chat, device.isMicrophoneOn);
  await sendButton().trigger("click");
  await chat.open(null);
  await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledOnce());
  expect(sendAudio.mock.calls[0][1]?.roomId).toBe(ANNA);
  expect(device.isMicrophoneOn()).toBe(false);
});

it("a recording goes on with its own buttons when the system takes the touch away", async () => {
  const button = chat.wrapper.get(".rec-btn");
  await button.trigger("touchstart", { touches: [{ clientX: 100, clientY: 500 }] });
  await vi.waitFor(() => expect(device.isMicrophoneOn()).toBe(true));
  await settle();
  expect(sendButton().exists()).toBe(false); // the finger holds it
  button.element.dispatchEvent(new Event("touchcancel")); // a call comes in
  await settle();
  await sendButton().trigger("click");
  await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledOnce());
});

it("a recording does not start after the chat was left within the first moment of the press", async () => {
  await chat.wrapper.get(".rec-btn").trigger("mousedown", { clientY: 500 });
  await chat.open(null);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(device.getUserMedia).not.toHaveBeenCalled();
});
