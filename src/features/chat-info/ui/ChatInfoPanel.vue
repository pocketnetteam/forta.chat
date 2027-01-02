<script setup lang="ts">
import { useChatStore } from "@/entities/chat";
import type { Message } from "@/entities/chat";
import { UserAvatar } from "@/entities/user";
import { useAuthStore } from "@/entities/auth";
import { hexEncode, hexDecode } from "@/shared/lib/matrix/functions";
import { MATRIX_SERVER } from "@/shared/config";
import { buildJoinUrl } from "@/shared/lib/invite-link";
import { useContacts } from "@/features/contacts/model/use-contacts";
import { matrixIdToAddress, isUnresolvedName } from "@/entities/chat/lib/chat-helpers";
import { useFileDownload } from "@/features/messaging/model/use-file-download";
import { useCallLauncher, CallProviderPicker } from "@/features/video-calls";
import { requestHide, showAgain } from "@/features/hidden-chats";
import { isHiddenChat } from "@/shared/lib/hidden-chats";
import ContextMenu from "@/shared/ui/context-menu/ContextMenu.vue";
import type { ContextMenuItem } from "@/shared/ui/context-menu/ContextMenu.vue";
import Toggle from "@/shared/ui/toggle/Toggle.vue";
import ChatInfoGallery from "./ChatInfoGallery.vue";
import RenameContactDialog from "./RenameContactDialog.vue";
import { shouldShowPeerRenamePencil } from "../lib/should-show-rename-pencil";
import { useResolvedRoomName } from "@/entities/chat/lib/use-resolved-room-name";
import { openBastyonProfile } from "@/shared/lib/open-profile-url";
import { copyToClipboard, shareLink } from "@/shared/lib/share-link";
import { useToast } from "@/shared/lib/use-toast";
import { getMatrixClientService } from "@/entities/matrix";

interface Props {
  show: boolean;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  close: [];
  openSearch: [];
  goToMessage: [messageId: string];
}>();

const { t } = useI18n();
const chatStore = useChatStore();
const authStore = useAuthStore();
const callLauncher = useCallLauncher();
const room = computed(() => chatStore.activeRoom);
const { resolve: resolveRoomName } = useResolvedRoomName();
const roomDisplayName = computed(() => resolveRoomName(room.value));

// ── Screen navigation ──
const screen = ref<"main" | "gallery">("main");
const galleryInitialTab = ref<"media" | "files" | "links" | "voice">("media");

// Reset screen when panel closes
watch(() => props.show, (v) => {
  if (!v) screen.value = "main";
});

// ── Media / file counts ──
const mediaCount = computed(() => {
  if (!room.value) return 0;
  return chatStore.activeMessages.filter(m => m.type === "image" || m.type === "video").length;
});

const fileCount = computed(() => {
  if (!room.value) return 0;
  return chatStore.activeMessages.filter(m => m.type === "file" || m.type === "audio").length;
});

// ── Invite link (group sharing) ──
// `stateMarker` ticks whenever this room's state events change. It exists so
// `roomPublic` / `inviteLink` can read from the Matrix SDK directly while
// remaining reactive — updating the moment another admin toggles public,
// without a manual refresh call.
const stateMarker = ref(0);
const togglingPublic = ref(false);
const linkCopied = ref(false);
const { toast: showToast } = useToast();

const roomPublic = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  stateMarker.value;
  if (!room.value?.isGroup) return false;
  return chatStore.isRoomPublic(room.value.id);
});

// A broader "shareable" signal: includes world_readable broadcast rooms,
// where the `join_rule` is still `"invite"` but anyone with the id can
// peek and the owners typically expect the link to be copyable. This is
// what most Bastyon release-note / announcement channels look like.
const roomShareable = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  stateMarker.value;
  if (!room.value?.isGroup) return false;
  return chatStore.isRoomShareableByLink(room.value.id);
});

// Bare-path join URL via the shared builder so Android App Links match the
// /join intent-filter (WEE-104). A browser without the app is caught by the
// static shim public/join/index.html, which bounces to the SPA hash route —
// no 404 (the old WEE-27 blocker). Native deep-linking also accepts forta://
// and legacy hash links via parse-invite-url.ts — see invite-link.ts.
const inviteLink = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  stateMarker.value;
  if (!room.value) return "";
  return buildJoinUrl(room.value.id);
});

// Subscribe to RoomState.events so toggles by *other* admins appear
// immediately in our UI.
let unsubscribeState: (() => void) | null = null;

watch(
  () => room.value?.id,
  (roomId) => {
    unsubscribeState?.();
    unsubscribeState = null;
    if (!roomId) return;
    try {
      const matrixService = getMatrixClientService();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const clientAny = matrixService.client as any;
      if (!clientAny?.on || !clientAny?.off) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const handler = (event: any) => {
        try {
          if (event?.getRoomId?.() !== roomId) return;
          const type = event?.getType?.();
          if (type === "m.room.join_rules" || type === "m.room.history_visibility") {
            stateMarker.value++;
          }
        } catch {
          /* defensive: SDK sometimes emits without full accessors */
        }
      };
      clientAny.on("RoomState.events", handler);
      // Capture client ref at subscribe time; detach defensively against the
      // case where the client instance was torn down (logout → login in the
      // same session) — optional-chaining the off() silences "not a function".
      unsubscribeState = () => {
        try {
          clientAny?.off?.("RoomState.events", handler);
        } catch {
          /* already destroyed — nothing to unwire */
        }
      };
    } catch {
      /* swallow — reactive marker isn't load-bearing for correctness */
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  unsubscribeState?.();
  unsubscribeState = null;
});

// Refresh encryption status when panel opens or room changes
watch([room, () => props.show], async ([r, visible]) => {
  if (!r || !visible) return;
  // Banned members come from the SDK member list — complete it when the SDK
  // lazy-loads members, then re-read it (the SDK room isn't reactive;
  // bannedMembers reads stateMarker for that).
  if (await chatStore.ensureRoomMembersLoaded(r.id)) stateMarker.value++;
  await chatStore.checkPeerKeys(r.id);
}, { immediate: true });

const togglePublic = async () => {
  if (!room.value || togglingPublic.value) return;
  togglingPublic.value = true;
  const newVal = !roomPublic.value;
  const ok = await chatStore.setRoomPublic(room.value.id, newVal);
  if (!ok) {
    showToast(t("shareGroup.toggleFailed"), "error");
  }
  // No optimistic update — RoomState.events fires after sendStateEvent and
  // the computed will flip on its own. This keeps the UI consistent with
  // what the server actually accepted.
  togglingPublic.value = false;
};

const copyInviteLink = async () => {
  try {
    await copyToClipboard(inviteLink.value);
    linkCopied.value = true;
    setTimeout(() => linkCopied.value = false, 2000);
  } catch {
    showToast(t("shareGroup.copyFailed"), "error");
  }
};

const shareInviteLink = async () => {
  try {
    await shareLink({
      url: inviteLink.value,
      title: t("shareGroup.shareTitle"),
      text: t("shareGroup.shareText", { name: room.value?.name ?? "" }),
    });
  } catch (e) {
    // AbortError fires when user dismisses the share sheet — silently ignore.
    if (e instanceof Error && e.name === "AbortError") return;
    // Web Share unavailable or native share failed — fall back to copy.
    await copyInviteLink();
  }
};

// ── Mute state ──
const isMuted = computed(() => {
  if (!room.value) return false;
  return chatStore.mutedRoomIds.has(room.value.id);
});

const toggleMute = () => {
  if (room.value) chatStore.toggleMuteRoom(room.value.id);
};

// ── Power levels ──
const powerLevels = computed(() => {
  if (!room.value) return { myLevel: 0, levels: {} };
  return chatStore.getRoomPowerLevels(room.value.id);
});

const isAdmin = computed(() => powerLevels.value.myLevel >= 50);

// room.members stores hex-encoded IDs. Resolve through chat-store → SDK
// `RoomMember.powerLevel` so legacy bastyon-chat groups (where the raw
// `power_levels.users` map may key admins by a different domain) still
// surface the correct admin/moderator badge.
const getMemberPowerLevel = (hexId: string): number => {
  if (!room.value) return 0;
  const matrixId = `@${hexId}:${MATRIX_SERVER}`;
  return chatStore.getMemberPowerLevelById(room.value.id, matrixId);
};

const isMemberAdmin = (hexId: string): boolean => getMemberPowerLevel(hexId) >= 50;

// Public / shareable-by-link rooms (roomShareable also covers Bastyon
// world_readable broadcast channels that keep join_rule="invite" — see its
// own doc comment) are typically large channels (hundreds/thousands of
// members). Rendering every one as a DOM row froze scrolling on low-end
// Android and, combined with UserAvatar's per-row profile fetch, meant
// opening this panel alone could kick off hundreds of network requests.
// Private/group rooms stay uncapped — E2E encryption already limits them to
// <50 members (canBeEncrypt).
//
// Admins of THIS room are exempt from the cap: kick/mute/promote (openMemberMenu)
// only ever operate on rows actually rendered here, and there is no other UI
// (the search box above only finds NEW users to invite, not existing members)
// to reach anyone past position 50 — capping for admins would make members
// beyond the cap permanently unmanageable in a large room.
const MEMBER_LIST_CAP = 50;
const visibleMembers = computed(() => {
  if (!room.value) return [];
  if (!roomShareable.value || isAdmin.value) return room.value.members;
  const capped = room.value.members.slice(0, MEMBER_LIST_CAP);
  // Member order is server/insertion order, not sorted — nothing guarantees
  // OUR row lands in the first 50. Without this, a non-admin ranked past the
  // cap would silently lose their own row (and the rename/mute/admin badges
  // gated on `member === myHexId`) in a large room.
  const self = myHexId.value;
  if (self && room.value.members.includes(self) && !capped.includes(self)) {
    return [...capped, self];
  }
  return capped;
});
const hiddenMemberCount = computed(() => {
  if (!room.value || !roomShareable.value || isAdmin.value) return 0;
  // room.members can be a partial list right after opening the room (full
  // member state is still landing via /sync) — chatStore.getRoomMemberCount
  // prefers the server summary (getJoinedMemberCount) for exactly this case,
  // matching how canBeEncrypt()/loadProfilesForRoomIds already treat member
  // counts elsewhere. Without this, the banner briefly undercounts (or
  // vanishes entirely) for a room whose local member list hasn't caught up.
  const totalCount = Math.max(chatStore.getRoomMemberCount(room.value.id), room.value.members.length);
  return Math.max(0, totalCount - visibleMembers.value.length);
});

// My hex ID for self-check (room.members are hex-encoded)
const myHexId = computed(() => hexEncode(authStore.address ?? "").toLowerCase());

// ── Avatar edit ──
const avatarInputRef = ref<HTMLInputElement | null>(null);
const uploadingAvatar = ref(false);

const handleAvatarClick = () => {
  if (!isAdmin.value || !room.value?.isGroup) return;
  avatarInputRef.value?.click();
};

const handleAvatarChange = async (e: Event) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file || !room.value) return;
  uploadingAvatar.value = true;
  await chatStore.setRoomAvatar(room.value.id, file);
  uploadingAvatar.value = false;
  // Reset input so the same file can be selected again
  if (avatarInputRef.value) avatarInputRef.value.value = "";
};

// ── Topic / description ──
const editingTopic = ref(false);
const topicDraft = ref("");
const savingTopic = ref(false);

const startEditTopic = () => {
  topicDraft.value = room.value?.topic ?? "";
  editingTopic.value = true;
};

const cancelEditTopic = () => {
  editingTopic.value = false;
};

const saveEditTopic = async () => {
  if (!room.value || savingTopic.value) return;
  savingTopic.value = true;
  await chatStore.setRoomTopic(room.value.id, topicDraft.value.trim());
  savingTopic.value = false;
  editingTopic.value = false;
};

// ── Add member overlay ──
const showAddMember = ref(false);
const { searchQuery: addSearchQuery, searchResults: addSearchResults, isSearching: addIsSearching, debouncedSearch: addDebouncedSearch } = useContacts();
const addingMember = ref(false);

const handleAddMemberSearch = (e: Event) => {
  const value = (e.target as HTMLInputElement).value;
  addSearchQuery.value = value;
  addDebouncedSearch(value);
};

// inviteMember expects raw address — search results give raw addresses
const handleAddMember = async (address: string) => {
  if (!room.value || addingMember.value) return;
  addingMember.value = true;
  const ok = await chatStore.inviteMember(room.value.id, address);
  addingMember.value = false;
  if (ok) {
    showAddMember.value = false;
    addSearchQuery.value = "";
  } else {
    // Surface failure to user — server-side rejection (insufficient power
    // level, banned target, network) was silently swallowed before, which
    // made the button appear broken to non-admin members.
    showToast(t("info.addMemberFailed"), "error");
  }
};

// ── Member actions — address here is a hex-encoded ID from room.members ──
const memberAction = ref<{ show: boolean; hexId: string; x: number; y: number }>({
  show: false, hexId: "", x: 0, y: 0,
});

const openMemberMenu = (e: MouseEvent, hexId: string) => {
  // Diagnostics: the member's chain profile and key count go to the console.
  void authStore.logUserProfile(hexDecode(hexId));
  if (!isAdmin.value) return;
  if (hexId === myHexId.value) return; // can't manage self
  memberAction.value = { show: true, hexId, x: e.clientX, y: e.clientY };
};

const kickingMember = ref(false);

// kickMember expects raw address — decode hex before passing
const handleKickMember = async () => {
  if (!room.value || kickingMember.value) return;
  kickingMember.value = true;
  const rawAddr = hexDecode(memberAction.value.hexId);
  await chatStore.kickMember(room.value.id, rawAddr);
  kickingMember.value = false;
  memberAction.value.show = false;
};

const togglingAdmin = ref(false);

// setMemberPowerLevel expects raw address — decode hex before passing
const handleToggleAdmin = async () => {
  if (!room.value || togglingAdmin.value) return;
  togglingAdmin.value = true;
  const hexId = memberAction.value.hexId;
  const rawAddr = hexDecode(hexId);
  const currentLevel = getMemberPowerLevel(hexId);
  const newLevel = currentLevel >= 50 ? 0 : 50;
  await chatStore.setMemberPowerLevel(room.value.id, rawAddr, newLevel);
  togglingAdmin.value = false;
  memberAction.value.show = false;
};

// ── Ban / Mute ──
const banningMember = ref(false);
const mutingMember = ref(false);

const handleBanMember = async () => {
  if (!room.value || banningMember.value) return;
  banningMember.value = true;
  const rawAddr = hexDecode(memberAction.value.hexId);
  await chatStore.banMember(room.value.id, rawAddr);
  banningMember.value = false;
  memberAction.value.show = false;
};

const handleToggleMute = async () => {
  if (!room.value || mutingMember.value) return;
  mutingMember.value = true;
  const rawAddr = hexDecode(memberAction.value.hexId);
  const muted = chatStore.isMemberMuted(room.value.id, memberAction.value.hexId);
  await chatStore.muteMember(room.value.id, rawAddr, !muted);
  mutingMember.value = false;
  memberAction.value.show = false;
};

const isActionMemberMuted = computed(() => {
  if (!room.value || !memberAction.value.hexId) return false;
  return chatStore.isMemberMuted(room.value.id, memberAction.value.hexId);
});

// ── Banned members ──
const bannedMembers = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  stateMarker.value;
  if (!room.value) return [];
  return chatStore.getBannedMembers(room.value.id);
});

const unbanningUser = ref<string | null>(null);

const handleUnban = async (userId: string) => {
  if (!room.value || unbanningUser.value) return;
  unbanningUser.value = userId;
  await chatStore.unbanMember(room.value.id, userId);
  unbanningUser.value = null;
};

const memberMenuStyle = computed(() => {
  const x = Math.min(memberAction.value.x, (window?.innerWidth ?? 800) - 200);
  const y = Math.min(memberAction.value.y, (window?.innerHeight ?? 600) - 250);
  return { left: `${x}px`, top: `${y}px` };
});

// ── Leave / Delete / Clear / Block — track which action was triggered ──
const confirmAction = ref<"leave" | "delete" | "clear" | "block" | null>(null);

const handleLeaveGroup = () => {
  if (!room.value) return;
  chatStore.leaveGroup(room.value.id);
  confirmAction.value = null;
  emit("close");
};

const handleDeleteChat = () => {
  if (!room.value) return;
  chatStore.removeRoom(room.value.id);
  confirmAction.value = null;
  emit("close");
};

const handleClearHistory = () => {
  if (!room.value) return;
  chatStore.clearHistory(room.value.id);
  confirmAction.value = null;
  emit("close");
};

// ── Call initiation ──
const startCall = (type: "voice" | "video", event?: MouseEvent) => {
  if (!room.value) return;
  // Groups get external-only options; DMs keep native Forta in the picker (WEE-57)
  const anchor = event ? { x: event.clientX, y: event.clientY } : undefined;
  void callLauncher.launch(room.value.id, type, !room.value.isGroup, anchor);
  emit("close");
};

// ── More context menu ──
const showMoreMenu = ref(false);
const moreMenuPos = ref({ x: 0, y: 0 });

const openMoreMenu = (e: MouseEvent) => {
  moreMenuPos.value = { x: e.clientX, y: e.clientY };
  showMoreMenu.value = true;
};

// SVG icon strings for ContextMenu items (v-html)
const SEARCH_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
const BELL_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
const VIDEO_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>';
const BROOM_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const BAN_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>';
const LOGOUT_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';
const TRASH_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const HIDE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24M1 1l22 22"/></svg>';
const UNHIDE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const RENAME_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';

const moreMenuItems = computed<ContextMenuItem[]>(() => {
  const items: ContextMenuItem[] = [];
  items.push({ label: t("chatInfo.searchInChat"), icon: SEARCH_ICON, action: "search" });
  items.push({
    label: isMuted.value ? t("chatInfo.unmuteNotifications") : t("chatInfo.muteNotifications"),
    icon: BELL_ICON,
    action: "toggleMute",
  });
  if (!room.value?.isGroup) {
    items.push({ label: t("chatInfo.videoCall"), icon: VIDEO_ICON, action: "videoCall" });
    // Rename contact lives here for DMs — keeps the main panel uncluttered.
    if (peerAddress.value && peerAddress.value !== myAddress.value) {
      items.push({
        label: chatStore.hasLocalAlias(peerAddress.value) ? t("contact.editAlias") : t("contact.addAlias"),
        icon: RENAME_ICON,
        action: "rename",
      });
    }
  }
  if (room.value) {
    items.push(isHiddenChat(room.value.id)
      ? { label: t("hiddenChats.unhide"), icon: UNHIDE_ICON, action: "unhide" }
      : { label: t("hiddenChats.hide"), icon: HIDE_ICON, action: "hide" });
  }
  items.push({ label: t("chatInfo.clearHistory"), icon: BROOM_ICON, action: "clearHistory" });
  if (!room.value?.isGroup) {
    items.push({ label: t("chatInfo.blockUser"), icon: BAN_ICON, action: "block", danger: true });
    items.push({ label: t("chatInfo.deleteChat"), icon: TRASH_ICON, action: "deleteChat", danger: true });
  } else {
    items.push({ label: t("chatInfo.leaveGroup"), icon: LOGOUT_ICON, action: "leave", danger: true });
    if (isAdmin.value) {
      items.push({ label: t("chatInfo.deleteGroup"), icon: TRASH_ICON, action: "deleteGroup", danger: true });
    }
  }
  return items;
});

const handleMoreAction = (action: string) => {
  showMoreMenu.value = false;
  switch (action) {
    case "search": emit("close"); emit("openSearch"); break;
    case "toggleMute": toggleMute(); break;
    case "videoCall": startCall("video"); break;
    case "rename": if (peerAddress.value) openRenameDialog(peerAddress.value); break;
    case "hide": if (room.value) requestHide([room.value.id]); emit("close"); break;
    case "unhide": if (room.value) showAgain([room.value.id]); break;
    case "clearHistory": confirmAction.value = "clear"; break;
    case "block": confirmAction.value = "block"; break;
    case "deleteChat": confirmAction.value = "delete"; break;
    case "leave": confirmAction.value = "leave"; break;
    case "deleteGroup": confirmAction.value = "delete"; break;
  }
};

// ── Peer info (1:1 DM) ──
// In a DM the peer can be either joined or still pending invitation. Search
// across both lists so we can show the peer's profile even before they accept.
const peerAddress = computed(() => {
  if (!room.value || room.value.isGroup) return null;
  const myHex = myHexId.value;
  const candidates = [
    ...room.value.members,
    ...(room.value.invitedMembers ?? []),
  ];
  const other = candidates.find(m => m !== myHex);
  return other ? hexDecode(other) : null;
});

const peerData = ref<{ name: string; about: string; site: string; image: string } | null>(null);

watch(() => peerAddress.value, async (addr) => {
  if (!addr) { peerData.value = null; return; }
  await authStore.loadUsersInfo([addr]);
  peerData.value = authStore.getBastyonUserData(addr) ?? null;
}, { immediate: true });

// Copy address to clipboard
const copiedAddress = ref(false);
const copyAddress = async () => {
  if (!peerAddress.value) return;
  await navigator.clipboard.writeText(peerAddress.value);
  copiedAddress.value = true;
  setTimeout(() => copiedAddress.value = false, 2000);
};

// ── Local contact alias (Session 51) ──
// Address can be either a raw Bastyon address (DM peer) or a hex-encoded
// member ID (group member). chatStore.setContactAlias accepts both forms.
const renameTarget = ref<string | null>(null);
const myAddress = computed(() => authStore.address ?? "");

const showPeerRenamePencil = computed(() =>
  shouldShowPeerRenamePencil(room.value?.isGroup ?? false, peerAddress.value, myAddress.value),
);

const openRenameDialog = (address: string) => {
  if (!address) return;
  // Never let the user "rename themselves" via this flow — that lives in
  // Profile and goes through Pocketnet/Matrix displayname.
  const raw = /^[a-f0-9]+$/i.test(address) ? hexDecode(address) : address;
  if (raw === myAddress.value) return;
  renameTarget.value = address;
};
const closeRenameDialog = () => { renameTarget.value = null; };
const handleAliasSave = async (alias: string) => {
  if (renameTarget.value) await chatStore.setContactAlias(renameTarget.value, alias);
  renameTarget.value = null;
};
const handleAliasRemove = async () => {
  if (renameTarget.value) await chatStore.setContactAlias(renameTarget.value, null);
  renameTarget.value = null;
};

// ── Media preview (last 4 thumbnails) ──
const recentMedia = computed<Message[]>(() =>
  chatStore.activeMessages
    .filter(m => m.type === "image" || m.type === "video")
    .slice(-4)
    .reverse()
);

const { getState: getMediaState, download: downloadMedia } = useFileDownload();

const ensureMediaLoaded = (msg: Message) => {
  const state = getMediaState(msg.id);
  if (!state.objectUrl && !state.loading) downloadMedia(msg);
};

const openGallery = (tab: "media" | "files" | "links" | "voice" = "media") => {
  galleryInitialTab.value = tab;
  screen.value = "gallery";
};
</script>

<template>
  <Teleport to="body">
    <transition name="panel-fade">
      <div
        v-if="props.show"
        class="fixed inset-0 z-40 bg-black/40"
        @click="emit('close')"
      />
    </transition>
    <transition name="panel-slide">
      <div
        v-if="props.show"
        class="safe-y fixed right-0 top-0 z-50 h-full w-full bg-background-total-theme shadow-xl sm:w-[360px] sm:max-w-full"
        @click.stop
      >
        <div v-if="room" class="flex h-full flex-col">
          <!-- Header -->
          <div class="flex h-14 shrink-0 items-center gap-3 border-b border-neutral-grad-0 px-4">
            <button
              class="btn-press flex h-11 w-11 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
              @click="emit('close')"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M18 6L6 18" /><path d="M6 6l12 12" />
              </svg>
            </button>
            <span class="text-base font-semibold text-text-color">{{ t("chatInfo.information") }}</span>
          </div>

          <!-- Screen: Main -->
          <div v-if="screen === 'main'" class="flex-1 overflow-y-auto">
            <!-- Avatar + Name -->
            <div class="flex flex-col items-center gap-3 p-6">
              <!-- Avatar with edit overlay for admin groups -->
              <div
                class="group relative"
                :class="isAdmin && room.isGroup ? 'cursor-pointer' : ''"
                @click="handleAvatarClick"
              >
                <UserAvatar
                  v-if="room.avatar?.startsWith('__pocketnet__:')"
                  :address="room.avatar.replace('__pocketnet__:', '')"
                  size="xl"
                />
                <Avatar v-else :src="room.avatar" :name="room.name" size="xl" />
                <!-- Camera overlay (admin + group only) -->
                <div
                  v-if="isAdmin && room.isGroup"
                  class="absolute inset-0 flex items-center justify-center rounded-full bg-black/40 opacity-0 transition-opacity group-hover:opacity-100"
                >
                  <div v-if="uploadingAvatar" class="contain-strict h-6 w-6 animate-spin rounded-full border-2 border-white border-t-transparent" />
                  <svg v-else width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                </div>
                <input
                  ref="avatarInputRef"
                  type="file"
                  accept="image/*"
                  class="hidden"
                  @change="handleAvatarChange"
                />
              </div>
              <div class="text-center">
                <div class="flex items-center justify-center gap-2">
                  <h2 v-if="isUnresolvedName(roomDisplayName)" class="h-5 w-32 animate-pulse rounded bg-neutral-grad-2" />
                  <h2 v-else class="text-lg font-semibold text-text-color">{{ roomDisplayName }}</h2>
                  <button
                    v-if="showPeerRenamePencil && peerAddress"
                    data-test="rename-peer-btn"
                    class="shrink-0 rounded p-1 text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-2/40 hover:text-text-color"
                    :title="chatStore.hasLocalAlias(peerAddress) ? t('contact.editAlias') : t('contact.addAlias')"
                    :aria-label="chatStore.hasLocalAlias(peerAddress) ? t('contact.editAlias') : t('contact.addAlias')"
                    @click="openRenameDialog(peerAddress)"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </button>
                </div>
                <p class="text-sm text-text-on-main-bg-color">
                  {{ room.isGroup ? t("info.members", { count: chatStore.getRoomMemberCount(room.id) }) : t("info.directMessage") }}
                </p>
                <p v-if="room.isGroup && chatStore.peerKeysStatus.get(room.id) === 'not-encrypted'" class="mt-1 flex items-center justify-center gap-1 text-xs text-text-on-main-bg-color/60">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>
                  {{ t("chat.unencryptedRoom") }}
                </p>

                <!-- Topic / Description -->
                <template v-if="room.isGroup">
                  <div v-if="!editingTopic" class="mt-2">
                    <p v-if="room.topic" class="text-xs text-text-on-main-bg-color">{{ room.topic }}</p>
                    <button
                      v-if="isAdmin"
                      class="mt-1 text-xs text-color-bg-ac hover:underline"
                      @click="startEditTopic"
                    >
                      {{ room.topic ? t("chatInfo.editDescription") : t("chatInfo.addDescription") }}
                    </button>
                  </div>
                  <div v-else class="mt-2 w-full text-left">
                    <textarea
                      autocomplete="off"
                      v-model="topicDraft"
                      class="w-full rounded-lg bg-chat-input-bg px-3 py-2 text-xs text-text-color outline-none placeholder:text-neutral-grad-2"
                      :placeholder="t('chatInfo.addDescription')"
                      rows="3"
                      maxlength="500"
                    />
                    <div class="mt-1 flex justify-end gap-2">
                      <button class="rounded px-2 py-1 text-xs text-text-on-main-bg-color hover:bg-neutral-grad-0" @click="cancelEditTopic">
                        {{ t("info.cancel") }}
                      </button>
                      <button
                        class="rounded bg-color-bg-ac px-2 py-1 text-xs text-white"
                        :disabled="savingTopic"
                        @click="saveEditTopic"
                      >
                        {{ savingTopic ? t("profile.saving") : t("profile.saveChanges") }}
                      </button>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <!-- Action buttons row -->
            <div class="flex items-center justify-center gap-6 pb-4">
              <!-- Chat button -->
              <button class="flex flex-col items-center gap-1" @click="emit('close')">
                <div class="flex h-10 w-10 items-center justify-center rounded-full bg-color-bg-ac/10 text-color-bg-ac transition-colors hover:bg-color-bg-ac/20">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                </div>
                <span class="text-[11px] text-text-on-main-bg-color">{{ t("chatInfo.chat") }}</span>
              </button>

              <!-- Call button (1:1 only) -->
              <button v-if="!room.isGroup" class="flex flex-col items-center gap-1" @click="startCall('voice', $event)">
                <div class="flex h-10 w-10 items-center justify-center rounded-full bg-color-bg-ac/10 text-color-bg-ac transition-colors hover:bg-color-bg-ac/20">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                  </svg>
                </div>
                <span class="text-[11px] text-text-on-main-bg-color">{{ t("chatInfo.call") }}</span>
              </button>

              <!-- More button -->
              <button class="flex flex-col items-center gap-1" @click="openMoreMenu">
                <div class="flex h-10 w-10 items-center justify-center rounded-full bg-color-bg-ac/10 text-color-bg-ac transition-colors hover:bg-color-bg-ac/20">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" />
                  </svg>
                </div>
                <span class="text-[11px] text-text-on-main-bg-color">{{ t("chatInfo.more") }}</span>
              </button>
            </div>

            <!-- Invite link section: any group that is public, world-readable,
                 or administrable. World-readable broadcast channels use
                 `join_rule=invite` but are still safe to share by link. -->
            <div v-if="room.isGroup && (isAdmin || roomShareable)" class="border-t border-neutral-grad-0 px-4 py-3">
              <div class="mb-2 flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color">
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                  </svg>
                  <span class="text-sm font-medium text-text-color">{{ t("shareGroup.inviteLink") }}</span>
                </div>
                <div v-if="isAdmin" class="flex items-center gap-2">
                  <span class="text-[11px] text-text-on-main-bg-color">{{ t("shareGroup.publicGroup") }}</span>
                  <Toggle :model-value="roomPublic" size="sm" :disabled="togglingPublic" @update:model-value="togglePublic" />
                </div>
              </div>

              <template v-if="roomShareable">
                <div class="flex items-center gap-2">
                  <input
                    autocomplete="off"
                    :value="inviteLink"
                    readonly
                    class="min-w-0 flex-1 rounded-lg bg-chat-input-bg px-3 py-2 text-xs text-text-color outline-none"
                    @click="($event.target as HTMLInputElement).select()"
                  />
                  <button
                    class="shrink-0 rounded-lg bg-color-bg-ac px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-color-bg-ac/90"
                    @click="copyInviteLink"
                  >
                    {{ linkCopied ? t("shareGroup.copied") : t("shareGroup.copyLink") }}
                  </button>
                  <button
                    class="shrink-0 flex h-8 w-8 items-center justify-center rounded-lg border border-neutral-grad-0 text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
                    :aria-label="t('shareGroup.share')"
                    @click="shareInviteLink"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="18" cy="5" r="3" />
                      <circle cx="6" cy="12" r="3" />
                      <circle cx="18" cy="19" r="3" />
                      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                    </svg>
                  </button>
                </div>
                <p class="mt-1.5 text-[11px] text-text-on-main-bg-color">{{ t("shareGroup.publicGroupHint") }}</p>
              </template>
              <template v-else>
                <p class="text-xs text-text-on-main-bg-color">
                  {{ isAdmin ? t("shareGroup.enablePublic") : t("shareGroup.publicGroupHint") }}
                </p>
              </template>
            </div>

            <!-- Contact info section (1:1 DM only) -->
            <div v-if="!room.isGroup && peerData" class="border-t border-neutral-grad-0 px-4 py-3">
              <!-- About -->
              <div v-if="peerData.about" class="mb-3">
                <div class="mb-1 text-xs text-text-on-main-bg-color">{{ t("chatInfo.about") }}</div>
                <div class="text-sm text-text-color">{{ peerData.about }}</div>
              </div>
              <!-- Website -->
              <div v-if="peerData.site" class="mb-3">
                <div class="mb-1 text-xs text-text-on-main-bg-color">{{ t("chatInfo.website") }}</div>
                <a :href="peerData.site" target="_blank" class="text-sm text-color-txt-ac hover:underline">{{ peerData.site }}</a>
              </div>
              <!-- Bastyon Address -->
              <div v-if="peerAddress">
                <div class="mb-1 text-xs text-text-on-main-bg-color">{{ t("chatInfo.address") }}</div>
                <button class="group flex items-center gap-2 text-sm text-text-color" @click="copyAddress">
                  <span class="font-mono text-xs">{{ peerAddress }}</span>
                  <svg v-if="!copiedAddress" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-color-txt-gray transition-colors group-hover:text-text-on-main-bg-color">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                  <span v-else class="text-xs text-color-good">{{ t("chatInfo.copied") }}</span>
                </button>
              </div>
              <!-- Profile link -->
              <div v-if="peerAddress" class="mt-3">
                <button
                  class="inline-flex items-center gap-2 text-sm text-color-txt-ac hover:underline"
                  @click="openBastyonProfile(peerAddress)"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                    <circle cx="12" cy="7" r="4" />
                  </svg>
                  {{ t("chatInfo.viewProfile") }}
                </button>
              </div>
              <!-- Rename contact (local alias) lives in the 3-dot More menu — see moreMenuItems. -->
            </div>

            <!-- Notifications toggle -->
            <div class="border-t border-neutral-grad-0 px-4 py-3">
              <div class="flex w-full items-center justify-between">
                <div class="flex items-center gap-3">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color">
                    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                  </svg>
                  <span class="text-sm text-text-color">{{ t("chatInfo.notifications") }}</span>
                </div>
                <Toggle :model-value="!isMuted" size="sm" @update:model-value="toggleMute" />
              </div>
            </div>

            <!-- Media preview section -->
            <div class="border-t border-neutral-grad-0 px-4 py-3">
              <button
                class="-mx-2 flex w-[calc(100%+16px)] items-center justify-between rounded-lg px-2 py-2 transition-colors hover:bg-neutral-grad-0"
                @click="openGallery('media')"
              >
                <span class="text-sm font-medium text-text-color">{{ t("chatInfo.mediaFilesLinks") }}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
              <!-- Thumbnail preview (last 4) -->
              <div v-if="recentMedia.length > 0" class="mt-2 grid grid-cols-4 gap-1">
                <div
                  v-for="msg in recentMedia"
                  :key="msg.id"
                  class="aspect-square cursor-pointer overflow-hidden rounded-md bg-neutral-grad-0"
                  @click="openGallery('media')"
                  @vue:mounted="ensureMediaLoaded(msg)"
                >
                  <img
                    v-if="getMediaState(msg.id).objectUrl"
                    :src="getMediaState(msg.id).objectUrl!"
                    alt=""
                    class="h-full w-full object-cover"
                  />
                  <div v-else class="h-full w-full animate-pulse" />
                </div>
              </div>
            </div>

            <!-- Members (group only) -->
            <div v-if="room.isGroup" class="border-t border-neutral-grad-0 px-4 py-3">
              <div class="mb-2 flex items-center justify-between">
                <span class="text-xs font-medium uppercase text-text-on-main-bg-color">
                  {{ t("chatInfo.members") }} ({{ chatStore.getRoomMemberCount(room.id) }})
                </span>
                <!-- Add member button — always visible for groups.
                     Server-side power-level check is the ultimate gate;
                     hiding the button client-side hid the action from
                     legacy bastyon-chat admins whose power_levels.users
                     map was keyed under a different Matrix domain
                     (isAdmin computed evaluated to false). Errors from
                     the server are surfaced via toast in handleAddMember. -->
                <button
                  class="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-color-bg-ac transition-colors hover:bg-neutral-grad-0"
                  @click="showAddMember = !showAddMember"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  {{ t("chatInfo.addMember") }}
                </button>
              </div>

              <!-- Add member search (inline) -->
              <div v-if="showAddMember" class="mb-3">
                <input
                  autocomplete="off"
                  :value="addSearchQuery"
                  type="text"
                  :placeholder="t('info.searchToAdd')"
                  class="mb-2 w-full rounded-lg bg-chat-input-bg px-3 py-2 text-sm text-text-color outline-none placeholder:text-neutral-grad-2"
                  @input="handleAddMemberSearch"
                />
                <div class="max-h-[200px] overflow-y-auto">
                  <div v-if="addIsSearching" class="flex justify-center py-2">
                    <div class="contain-strict h-5 w-5 animate-spin rounded-full border-2 border-color-bg-ac border-t-transparent" />
                  </div>
                  <button
                    v-for="user in addSearchResults"
                    :key="user.address"
                    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-grad-0"
                    :disabled="addingMember"
                    @click="handleAddMember(user.address)"
                  >
                    <UserAvatar :address="user.address" size="sm" />
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-sm text-text-color">{{ user.name }}</div>
                    </div>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-color-bg-ac">
                      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                  </button>
                  <div v-if="addSearchResults.length === 0 && addSearchQuery && !addIsSearching" class="py-2 text-center text-xs text-text-on-main-bg-color">
                    {{ t("info.noUsersFound") }}
                  </div>
                </div>
              </div>

              <!-- Member list — joined first, invited (pending) below with badge -->
              <div class="flex flex-col gap-1">
                <!-- Joined members (capped for public rooms, see visibleMembers) -->
                <div
                  v-for="member in visibleMembers"
                  :key="`join-${member}`"
                  class="group flex items-center gap-3 rounded-lg px-2 py-2 transition-colors"
                  :class="isAdmin && member !== myHexId ? 'cursor-pointer hover:bg-neutral-grad-0' : ''"
                  @click="(e: MouseEvent) => openMemberMenu(e, member)"
                >
                  <UserAvatar :address="hexDecode(member)" size="sm" />
                  <span class="min-w-0 flex-1 truncate text-sm text-text-color">
                    {{ chatStore.getDisplayName(member) }}
                  </span>
                  <button
                    v-if="member !== myHexId"
                    class="rename-member-btn shrink-0 rounded p-1 text-text-on-main-bg-color transition-opacity hover:bg-neutral-grad-2/40 hover:text-text-color"
                    :title="chatStore.hasLocalAlias(member) ? t('contact.editAlias') : t('contact.addAlias')"
                    :aria-label="chatStore.hasLocalAlias(member) ? t('contact.editAlias') : t('contact.addAlias')"
                    @click.stop="openRenameDialog(member)"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </button>
                  <span
                    v-if="chatStore.isMemberMuted(room.id, member)"
                    class="shrink-0 rounded bg-neutral-grad-2/30 px-1.5 py-0.5 text-[10px] font-medium text-text-on-main-bg-color"
                  >
                    {{ t("info.muted") }}
                  </span>
                  <span
                    v-if="isMemberAdmin(member)"
                    class="shrink-0 rounded bg-color-bg-ac/15 px-1.5 py-0.5 text-[10px] font-medium text-color-bg-ac"
                  >
                    {{ t("info.admin") }}
                  </span>
                </div>

                <!-- Public room member list is capped (see visibleMembers) — the
                     rest resolve lazily elsewhere (message avatars, search) rather
                     than being fetched/rendered just for this panel. -->
                <div
                  v-if="hiddenMemberCount > 0"
                  class="px-2 py-2 text-xs text-text-on-main-bg-color"
                >
                  {{ t("info.andNMore", { count: hiddenMemberCount }) }}
                </div>

                <!-- Invited (pending) members. Same menu — Matrix `kick` API
                     is server-side disinvite for invitees, so admin can
                     cancel an invitation through the existing flow. -->
                <div
                  v-for="member in (room.invitedMembers ?? [])"
                  :key="`invite-${member}`"
                  class="flex items-center gap-3 rounded-lg px-2 py-2 opacity-60 transition-colors"
                  :class="isAdmin ? 'cursor-pointer hover:bg-neutral-grad-0' : ''"
                  @click="(e: MouseEvent) => openMemberMenu(e, member)"
                >
                  <UserAvatar :address="hexDecode(member)" size="sm" />
                  <span class="min-w-0 flex-1 truncate text-sm text-text-color">
                    {{ chatStore.getDisplayName(member) }}
                  </span>
                  <span
                    class="shrink-0 rounded bg-yellow-500/15 px-1.5 py-0.5 text-[10px] font-medium text-yellow-600"
                  >
                    {{ t("info.invited") }}
                  </span>
                </div>
              </div>

              <!-- Banned members (admin only) -->
              <div v-if="isAdmin && bannedMembers.length > 0" class="mt-3">
                <div class="mb-2 text-xs font-medium uppercase text-text-on-main-bg-color">
                  {{ t("info.banned", { count: bannedMembers.length }) }}
                </div>
                <div class="flex flex-col gap-1">
                  <div
                    v-for="banned in bannedMembers"
                    :key="banned.userId"
                    class="flex items-center gap-3 rounded-lg px-2 py-2"
                  >
                    <UserAvatar :address="matrixIdToAddress(banned.userId)" size="sm" />
                    <span class="min-w-0 flex-1 truncate text-sm text-text-on-main-bg-color line-through">
                      {{ banned.name }}
                    </span>
                    <button
                      class="shrink-0 rounded px-2 py-0.5 text-xs text-color-bg-ac hover:bg-neutral-grad-0"
                      :disabled="unbanningUser === banned.userId"
                      @click="handleUnban(banned.userId)"
                    >
                      {{ unbanningUser === banned.userId ? "..." : t("info.unban") }}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Danger zone -->
            <div class="border-t border-neutral-grad-0 px-4 py-3">
              <button
                class="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-sm text-color-bad transition-colors hover:bg-neutral-grad-0"
                @click="confirmAction = 'leave'"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
                {{ room.isGroup ? t("chatInfo.leaveGroup") : t("chatInfo.deleteChat") }}
              </button>

              <!-- Delete group button (admin only) -->
              <button
                v-if="room.isGroup && isAdmin"
                class="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-sm text-color-bad transition-colors hover:bg-neutral-grad-0"
                @click="confirmAction = 'delete'"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                </svg>
                {{ t("chatInfo.deleteGroup") }}
              </button>

              <!-- Confirmation dialog -->
              <transition name="panel-fade">
                <div
                  v-if="confirmAction"
                  class="mt-3 rounded-lg border border-color-bad/30 bg-color-bad/5 p-3"
                >
                  <p class="mb-3 text-sm text-text-color">
                    <template v-if="confirmAction === 'delete'">
                      {{ t("chatInfo.confirmDeleteGroup") }}
                    </template>
                    <template v-else-if="confirmAction === 'leave'">
                      {{ t("chatInfo.confirmLeave") }}
                    </template>
                    <template v-else-if="confirmAction === 'clear'">
                      {{ t("chatInfo.confirmClear") }}
                    </template>
                    <template v-else-if="confirmAction === 'block'">
                      {{ t("chatInfo.confirmBlock") }}
                    </template>
                    <template v-else>
                      {{ t("chatInfo.confirmDelete") }}
                    </template>
                  </p>
                  <div class="flex gap-2">
                    <button
                      class="flex-1 rounded-lg bg-neutral-grad-0 px-3 py-2 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-2"
                      @click="confirmAction = null"
                    >
                      {{ t("info.cancel") }}
                    </button>
                    <button
                      class="flex-1 rounded-lg bg-color-bad px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-color-bad/90"
                      @click="confirmAction === 'delete' ? handleDeleteChat() : confirmAction === 'clear' ? handleClearHistory() : (confirmAction === 'leave' && room?.isGroup ? handleLeaveGroup() : handleDeleteChat())"
                    >
                      {{ confirmAction === 'delete' ? t("info.delete") : confirmAction === 'clear' ? t("chatInfo.clearConfirmButton") : (confirmAction === 'leave' && room?.isGroup ? t("info.leave") : t("info.delete")) }}
                    </button>
                  </div>
                </div>
              </transition>
            </div>
          </div>

          <!-- Screen: Gallery -->
          <ChatInfoGallery
            v-else-if="screen === 'gallery'"
            :initial-tab="galleryInitialTab"
            @back="screen = 'main'"
            @go-to-message="(id) => { emit('goToMessage', id); emit('close'); }"
          />
        </div>
      </div>
    </transition>

    <!-- More context menu -->
    <ContextMenu
      :show="showMoreMenu"
      :x="moreMenuPos.x"
      :y="moreMenuPos.y"
      :items="moreMenuItems"
      @close="showMoreMenu = false"
      @select="handleMoreAction"
    />

    <!-- Member action menu (admin) -->
    <transition name="panel-fade">
      <div
        v-if="memberAction.show"
        class="fixed inset-0 z-[60]"
        @click="memberAction.show = false"
      >
        <div
          class="absolute w-52 overflow-hidden rounded-xl border border-neutral-grad-0 bg-background-total-theme shadow-lg"
          :style="memberMenuStyle"
          @click.stop
        >
          <!-- Member info header -->
          <div class="flex items-center gap-3 border-b border-neutral-grad-0 px-4 py-3">
            <UserAvatar :address="hexDecode(memberAction.hexId)" size="sm" />
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-medium text-text-color">
                {{ chatStore.getDisplayName(memberAction.hexId) }}
              </div>
              <span
                v-if="isMemberAdmin(memberAction.hexId)"
                class="text-[10px] font-medium text-color-bg-ac"
              >
                {{ t("info.adminLabel") }}
              </span>
            </div>
          </div>

          <div class="py-1">
            <button
              class="flex w-full items-center gap-3 px-4 py-2.5 text-sm text-text-color hover:bg-neutral-grad-0"
              :disabled="togglingAdmin"
              @click="handleToggleAdmin"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              {{ isMemberAdmin(memberAction.hexId) ? t("info.removeAdmin") : t("info.makeAdmin") }}
            </button>
            <!-- Mute / Unmute -->
            <button
              class="flex w-full items-center gap-3 px-4 py-2.5 text-sm text-text-color hover:bg-neutral-grad-0"
              :disabled="mutingMember"
              @click="handleToggleMute"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path v-if="isActionMemberMuted" d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                <path v-if="isActionMemberMuted" d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line v-if="!isActionMemberMuted" x1="1" y1="1" x2="23" y2="23" />
                <path v-if="!isActionMemberMuted" d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                <path v-if="!isActionMemberMuted" d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.49-.36 2.18" />
              </svg>
              {{ isActionMemberMuted ? t("info.unmute") : t("info.muteInChat") }}
            </button>
            <!-- Kick -->
            <button
              class="flex w-full items-center gap-3 px-4 py-2.5 text-sm text-color-bad hover:bg-neutral-grad-0"
              :disabled="kickingMember"
              @click="handleKickMember"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="8.5" cy="7" r="4" />
                <line x1="18" y1="8" x2="23" y2="13" /><line x1="23" y1="8" x2="18" y2="13" />
              </svg>
              {{ t("info.removeFromGroup") }}
            </button>
            <!-- Ban -->
            <button
              class="flex w-full items-center gap-3 px-4 py-2.5 text-sm text-color-bad hover:bg-neutral-grad-0"
              :disabled="banningMember"
              @click="handleBanMember"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="10" />
                <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
              </svg>
              {{ t("info.banFromGroup") }}
            </button>
          </div>
        </div>
      </div>
    </transition>

    <!-- Rename contact dialog (Session 51) — local alias for DM peer or
         group member. Overlays the whole info panel. -->
    <RenameContactDialog
      v-if="renameTarget"
      :address="renameTarget"
      :current-alias="chatStore.getLocalAlias(renameTarget)"
      @save="handleAliasSave"
      @remove="handleAliasRemove"
      @close="closeRenameDialog"
    />

    <!-- WEE-57: external call-provider picker -->
    <CallProviderPicker
      :show="callLauncher.pickerOpen.value"
      :options="callLauncher.pickerOptions.value"
      :x="callLauncher.pickerAnchor.value.x"
      :y="callLauncher.pickerAnchor.value.y"
      @pick="callLauncher.pick"
      @close="callLauncher.closePicker"
    />
  </Teleport>
</template>

<style scoped>
.panel-fade-enter-active {
  transition: opacity 0.25s ease-out;
}
.panel-fade-leave-active {
  transition: opacity 0.2s ease-in;
}
.panel-fade-enter-from,
.panel-fade-leave-to {
  opacity: 0;
}
.panel-slide-enter-active {
  transition: transform 0.3s cubic-bezier(0.32, 0.72, 0, 1);
}
.panel-slide-leave-active {
  transition: transform 0.2s ease-in;
}
.panel-slide-enter-from,
.panel-slide-leave-to {
  transform: translateX(100%);
}

/* Per-member rename button:
 *  - Pointer:fine (mouse) — hover-reveal so the row stays uncluttered.
 *  - Pointer:coarse (touch / Android) — always visible at low opacity so it
 *    remains tappable. Hover doesn't work reliably on touch WebViews. */
.rename-member-btn {
  opacity: 0;
}
@media (hover: hover) and (pointer: fine) {
  .group:hover .rename-member-btn,
  .rename-member-btn:focus-visible {
    opacity: 1;
  }
}
@media (hover: none), (pointer: coarse) {
  .rename-member-btn {
    opacity: 0.6;
  }
}
</style>
