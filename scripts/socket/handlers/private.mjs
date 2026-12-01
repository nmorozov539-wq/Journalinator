import { privateStore } from "../../store/private-store.mjs";
import { notifyUser } from "../transport.mjs";

export async function handlePrivateCreate(shared, message, senderUserId) {
      const user = game.users.get(senderUserId);
      if (!user) return;
      try {
        await privateStore.createFor(user);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}

export async function handlePrivateAccept(shared, message, senderUserId) {
      const page = privateStore.findPending(senderUserId);
      if (!page) return;
      try {
        await privateStore.accept(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}

export async function handlePrivateDecline(shared, message, senderUserId) {
      const page = privateStore.findPending(senderUserId);
      if (!page) return;
      try {
        await privateStore.decline(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}
