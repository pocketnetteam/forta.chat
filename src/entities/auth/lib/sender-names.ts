import { yieldToMain } from "@/shared/lib/yield-to-main";

interface NamedMember {
  userId: string;
  name: string;
}

interface SenderNameSources {
  /** Chats of the Matrix SDK; the first name found for a person counts. */
  sdkRooms: ReadonlyArray<{ getJoinedMembers(): NamedMember[] }>;
  /** Stored chats: they and the profile cache name the people the SDK's member lists leave out. */
  chatRooms: ReadonlyArray<{ members: readonly string[] }>;
  matrixId(hexId: string): string;
  /** Profile name of a stored member, empty while there is no proper one. */
  profileName(hexId: string): string;
}

/** Chats and members handled between two pauses: a few milliseconds on a phone. */
const STEPS_PER_SLICE = 300;

/**
 * Display names of everybody the account shares a chat with, for the native
 * notification builder. Thousands of chats in one go held the screen for
 * 0.2-0.3 s, right after the chat list had appeared.
 */
export async function collectSenderNames(sources: SenderNameSources): Promise<Record<string, string>> {
  const senders: Record<string, string> = {};
  let steps = 0;
  const pauseIfDue = async (done: number) => {
    steps += done;
    if (steps < STEPS_PER_SLICE) return;
    steps = 0;
    await yieldToMain();
  };

  for (const room of sources.sdkRooms) {
    const members = room.getJoinedMembers();
    for (const { userId, name } of members) {
      if (name && name !== userId && !senders[userId]) senders[userId] = name;
    }
    await pauseIfDue(1 + members.length);
  }
  for (const room of sources.chatRooms) {
    for (const hexId of room.members) {
      const userId = sources.matrixId(hexId);
      if (senders[userId]) continue;
      const name = sources.profileName(hexId);
      if (name) senders[userId] = name;
    }
    await pauseIfDue(1 + room.members.length);
  }
  return senders;
}
