import { privateStore } from "../../store/private-store.mjs";
import { notifyUser } from "../transport.mjs";

/**
 * Shared writing is independent: private workspace saves are plain owner-local document writes
 * through `privateStore.save`, so the old GM-mediated `privateSave` handler is retired.
 * Only the narrow private-desk lifecycle commands remain on the socket admin path.
 */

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
      try {
        const page = privateStore.pendingFor(senderUserId);
        if (!page) return;
        await privateStore.accept(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}

export async function handlePrivateDecline(shared, message, senderUserId) {
      try {
        const page = privateStore.pendingFor(senderUserId);
        if (!page) return;
        await privateStore.decline(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}
