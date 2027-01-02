// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { clearAccountLocalStorage } from "../clear-account-storage";

it("signing out takes the list of hidden chats along, of this account only", () => {
  for (const address of ["PAnna", "PWork"]) {
    localStorage.setItem(`forta-chat:hidden-chats:${address}`, '{"v":1,"main":{"chats":["!a:s"]}}');
  }
  clearAccountLocalStorage("PAnna");
  expect(Object.keys(localStorage)).toEqual(["forta-chat:hidden-chats:PWork"]);
});
