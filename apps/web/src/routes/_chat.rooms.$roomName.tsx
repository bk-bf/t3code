import { createFileRoute } from "@tanstack/react-router";

import { RoomPage } from "../bots/RoomPage";

export const Route = createFileRoute("/_chat/rooms/$roomName")({
  component: RoomRoute,
});

function RoomRoute() {
  const params = Route.useParams();
  return <RoomPage name={params.roomName} />;
}
