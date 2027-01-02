// @vitest-environment happy-dom
/**
 * What was picked, recorded or written for a chat goes to that chat, although a
 * tap on a notification has opened another one before Send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { stubRecording } from "../../model/__tests__/recording-test-stubs";
import AttachmentPanel from "../AttachmentPanel.vue";
import MediaPreview from "../MediaPreview.vue";
import PollCreator from "../PollCreator.vue";
import { mountComposer, recordHandsFree, settle, type ComposerHarness } from "./composer-test-helpers";

const ANNA = "!anna:server";
const BOSS = "!boss:server";

interface SendOptions { roomId?: string; caption?: string }
const fakes = vi.hoisted(() => {
  /** What left for the outbox, in order. */
  const sent: string[] = [];
  const save = (what: string, room: string | null | undefined) => { sent.push(`${room}: ${what}`); return true; };
  const inRoom = (options?: SendOptions) => options?.roomId ?? chat.store.activeRoomId;
  const senders = {
    sendMessage: vi.fn(async (text: string, _noPreview?: boolean, room = chat.store.activeRoomId) => save(text, room)),
    sendImage: vi.fn(async (file: File, options?: SendOptions) => save(file.name + (options?.caption ? ` "${options.caption}"` : ""), inRoom(options))),
    sendFile: vi.fn(async (file: File, options?: SendOptions) => save(file.name, inRoom(options))),
    sendAudio: vi.fn(async (_file: File, options?: SendOptions) => save("voice", inRoom(options))),
    sendVideoCircle: vi.fn(async (_file: File, options?: SendOptions) => save("circle", inRoom(options))),
    sendPoll: vi.fn((question: string, _options: string[], room = chat.store.activeRoomId) => save(question, room)),
    sendReply: vi.fn(), sendForward: vi.fn(), forwardMessages: vi.fn(), editMessage: vi.fn(),
    setTyping: vi.fn(), sendGif: vi.fn(), sendRemoteImage: vi.fn(),
  };
  return { sent, senders };
});
const { sent, senders } = fakes;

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
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string, values?: { name?: string }) => values?.name ? `${key} ${values.name}` : key, locale: { value: "en" } }),
  tRaw: (key: string) => key,
}));

let chat: ComposerHarness;

const file = (name: string, type: string) => new File(["x"], name, { type });
/** Opens the file picker of the phone in the open chat. The files come back later. */
const openPicker = async (kind: "photo" | "file") => {
  chat.wrapper.findComponent(AttachmentPanel).vm.$emit(`select-${kind}`);
  await settle();
  const input = chat.wrapper.get<HTMLInputElement>(`input[type="file"]${kind === "photo" ? "[accept]" : ":not([accept])"}`);
  return async (...files: File[]) => {
    Object.defineProperty(input.element, "files", { value: files, configurable: true });
    await input.trigger("change");
    await settle();
  };
};
const preview = () => chat.wrapper.findComponent(MediaPreview);
const sendPreviewed = async (caption = "") => {
  if (caption) preview().vm.$emit("update:caption", caption);
  await settle();
  preview().vm.$emit("send");
  await settle();
};

beforeEach(async () => {
  for (const level of ["info", "warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  localStorage.clear();
  sent.length = 0;
  chat = mountComposer({ [ANNA]: "Anna", [BOSS]: "Boss" });
  await chat.open(ANNA);
});
afterEach(() => {
  chat.wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("photos, videos and files", () => {
  it("previewed for one chat are not sent to the chat that was opened behind the preview", async () => {
    await (await openPicker("photo"))(file("beach.jpg", "image/jpeg"));
    expect(preview().props("recipient")).toBe("");
    await chat.open(BOSS);
    expect(preview().props("recipient")).toBe("Anna");
    await sendPreviewed();
    expect(sent).toEqual([`${ANNA}: beach.jpg`]);
    expect(preview().props("show")).toBe(false);
  });

  it.each(["photo", "file"] as const)("go to the chat where the %s picker was opened", async (kind) => {
    const pick = await openPicker(kind);
    await chat.open(BOSS);
    await pick(file("contract", kind === "photo" ? "image/png" : "application/pdf"));
    if (kind === "photo") await sendPreviewed();
    expect(sent).toEqual([`${ANNA}: contract`]);
  });

  it("arrive in the order they were picked, with the caption on the last photo", async () => {
    const converted = deferred<void>();
    senders.sendImage.mockImplementationOnce(async (photo) => {
      await converted.promise; // a large one
      sent.push(photo.name);
      return true;
    });
    await (await openPicker("photo"))(file("1.jpg", "image/jpeg"), file("2.jpg", "image/jpeg"));
    await sendPreviewed("our trip");
    converted.resolve();
    await settle();
    expect(sent).toEqual(["1.jpg", `${ANNA}: 2.jpg "our trip"`]);
  });

  it("keep the caption of a video: it follows as a text", async () => {
    await (await openPicker("photo"))(file("1.jpg", "image/jpeg"), file("2.mp4", "video/mp4"));
    await sendPreviewed("our trip");
    expect(sent).toEqual([`${ANNA}: 1.jpg`, `${ANNA}: 2.mp4`, `${ANNA}: our trip`]);
  });

  it("give the caption back when it could not be saved", async () => {
    senders.sendImage.mockResolvedValueOnce(false); // no space left on the phone
    await (await openPicker("photo"))(file("1.jpg", "image/jpeg"));
    await chat.open(BOSS);
    await sendPreviewed("our trip");
    expect(sent).toEqual([]);
    expect(chat.field()).toBe("");
    await chat.open(ANNA);
    expect(chat.field()).toBe("our trip");
  });

  it("go out once when Enter is hit twice in the caption", async () => {
    await (await openPicker("photo"))(file("1.jpg", "image/jpeg"));
    preview().vm.$emit("send");
    preview().vm.$emit("send");
    await settle();
    expect(sent).toEqual([`${ANNA}: 1.jpg`]);
  });

  it("do not stop at one that fails", async () => {
    senders.sendImage.mockRejectedValueOnce(new Error("cannot be converted"));
    await (await openPicker("photo"))(file("1.heic", "image/heic"), file("2.jpg", "image/jpeg"));
    await sendPreviewed();
    expect(sent).toEqual([`${ANNA}: 2.jpg`]);
  });
});

it("a recording goes to the chat where it was started, and says so in another one", async () => {
  const device = stubRecording();
  const recipient = () => chat.wrapper.find('[data-testid="recording-recipient"]');
  await recordHandsFree(chat, device.isMicrophoneOn);
  expect(recipient().exists()).toBe(false);
  await chat.open(BOSS);
  expect(recipient().text()).toBe("composer.recipient Anna");
  await chat.wrapper.get('button[title="Send"]').trigger("click");
  await vi.waitFor(() => expect(sent).toEqual([`${ANNA}: voice`]));
  await settle();
  expect(recipient().exists()).toBe(false);
});

it("a poll goes to the chat it was written for", async () => {
  chat.wrapper.findComponent(AttachmentPanel).vm.$emit("select-poll");
  await settle();
  await chat.open(BOSS);
  const creator = chat.wrapper.findComponent(PollCreator);
  expect(creator.props("recipient")).toBe("Anna");
  creator.vm.$emit("create", "Lunch?", ["Yes", "No"]);
  await settle();
  expect(sent).toEqual([`${ANNA}: Lunch?`]);
  expect(chat.wrapper.findComponent(PollCreator).exists()).toBe(false);
});
