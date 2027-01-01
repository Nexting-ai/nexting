import { createContext, useContext } from "react";
import { ImageCache } from "../../../electron/shared/image-cache";
import type { ComputerIdentity } from "./computer-api";

const Images = createContext<(ComputerIdentity & { cache: ImageCache }) | null>(null);

export function useConversationImages(scope: ComputerIdentity | null) {
  const owner = useContext(Images);
  return owner && scope && owner.accountId === scope.accountId && owner.sourceDeviceId === scope.sourceDeviceId
    ? owner.cache : undefined;
}
