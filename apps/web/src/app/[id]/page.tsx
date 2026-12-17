"use client";

import { useParams } from "next/navigation";
import { ChatWorkspace } from "@/components/chat-workspace";

export default function ChatByIdPage() {
  const params = useParams<{ id: string }>();
  return <ChatWorkspace key={params.id} initialChatId={params.id} />;
}
