import { describe, expect, it } from "vitest";
import {
  createChatUnreadState,
  parseDomFallbackSnapshot,
  parseIncomingChatPayload,
  parseInterceptedPayload,
} from "../src/core/shopee-parser.js";

describe("Shopee Incoming Chat & Buyer Conversation Parser", () => {
  it("[CHAT-01] emits a typed IncomingChatEvent for a buyer conversation via parseIncomingChatPayload and parseInterceptedPayload", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations/conv-901",
      status: 200,
      detectedAtMs: 1_732_680_100_000,
      body: {
        code: 0,
        data: {
          conversation_id: "conv-901",
          message_id: "msg-44",
          sender_type: "buyer",
          buyer_name: "budi_shopper",
          unread_count: 2,
          buyer_phone: "+628123456789",
        },
      },
    };

    const directChatResult = parseIncomingChatPayload(envelope);
    expect(directChatResult.sessionExpired).toBe(false);
    expect(directChatResult.events).toHaveLength(1);
    expect(directChatResult.events[0]).toEqual({
      kind: "incoming-chat",
      regionId: "seller.shopee.co.id",
      conversationId: "conv-901",
      messageId: "msg-44",
      buyerName: "budi_shopper",
      unreadCount: 2,
      unreadDelta: 2,
      detectedAtMs: 1_732_680_100_000,
      detectionSource: "network-intercept",
    });

    const unifiedResult = parseInterceptedPayload(envelope);
    expect(unifiedResult.sessionExpired).toBe(false);
    expect(unifiedResult.events).toEqual(directChatResult.events);
    expect(JSON.stringify(unifiedResult.events[0])).not.toContain("+628123456789");
  });

  it("[CHAT-01] supports list-based Webchat payloads with multiple conversations", () => {
    const envelope = {
      url: "https://seller.shopee.sg/webchat/api/v1.2/conversations",
      detectedAtMs: 1_732_680_105_000,
      body: {
        data: {
          list: [
            {
              conversation_id: "conv-sg-1",
              message_id: "msg-sg-9",
              sender_type: "buyer",
              buyer_name: "alice_sg",
              unread_count: 1,
            },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);
    expect(result.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.sg",
        conversationId: "conv-sg-1",
        messageId: "msg-sg-9",
        buyerName: "alice_sg",
        unreadCount: 1,
        unreadDelta: 1,
        detectedAtMs: 1_732_680_105_000,
        detectionSource: "network-intercept",
      },
    ]);
  });

  it("[CHAT-02] excludes system, platform_announcement, promotion, and shopee_official items", () => {
    const chatState = createChatUnreadState(3);
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/notifications/unread",
      detectedAtMs: 1_732_680_110_000,
      body: {
        data: {
          notifications: [
            {
              conversation_id: "sys-1",
              category: "system",
              unread_count: 4,
            },
            {
              conversation_id: "ann-1",
              notification_type: "platform_announcement",
              unread_count: 2,
            },
            {
              conversation_id: "promo-1",
              type: "promotion",
              unread_count: 9,
            },
            {
              conversation_id: "official-1",
              sender_type: "shopee_official",
              unread_count: 1,
            },
          ],
        },
      },
    };

    const chatResult = parseIncomingChatPayload(envelope, { chatUnreadState: chatState });
    expect(chatResult.events).toEqual([]);
    expect(chatState.unreadCount).toBe(3);

    const unifiedResult = parseInterceptedPayload(envelope);
    expect(unifiedResult.events).toEqual([]);
  });

  it("[CHAT-03] emits IncomingChatEvent via DOM fallback when Webchat API shape is unrecognized and badge increases 1 -> 3", () => {
    const shiftedApiResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/webchat/api/v9/shifted_conversations",
      body: {
        code: 0,
        data: {
          renamed_threads_v9: [{ threadKey: "conv-901", count: 3 }],
        },
      },
    });
    expect(shiftedApiResult.events).toEqual([]);
    expect(shiftedApiResult.diagnostics.length).toBeGreaterThan(0);

    const domResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/webchat/conversations",
      detectedAtMs: 1_732_680_120_000,
      previousChatUnreadCount: 1,
      chatUnreadCount: 3,
    });

    expect(domResult.sessionExpired).toBe(false);
    expect(domResult.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.co.id",
        unreadCount: 3,
        unreadDelta: 2,
        detectedAtMs: 1_732_680_120_000,
        detectionSource: "dom-fallback",
      },
    ]);

    const state = createChatUnreadState(1);
    const nonOrderTabDomResult = parseDomFallbackSnapshot(
      {
        url: "https://seller.shopee.co.id/portal/sale/order?type=shipping",
        detectedAtMs: 1_732_680_125_000,
        chatUnreadCount: 3,
      },
      { chatUnreadState: state },
    );
    expect(nonOrderTabDomResult.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.co.id",
        unreadCount: 3,
        unreadDelta: 2,
        detectedAtMs: 1_732_680_125_000,
        detectionSource: "dom-fallback",
      },
    ]);
    expect(state.unreadCount).toBe(3);
  });

  it("[ERR-CHAT-01] rejects unread_count: 'NaN' and payloads lacking both valid buyer conversation_id and positive integer unread counter without throwing", () => {
    const nanPayloadResult = parseIncomingChatPayload({
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
      body: {
        conversation_id: "conv-901",
        sender_type: "buyer",
        unread_count: "NaN",
      },
    });
    expect(nanPayloadResult.events).toEqual([]);
    expect(nanPayloadResult.diagnostics.length).toBeGreaterThan(0);

    const nanUnifiedResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
      body: {
        data: {
          conversations: [
            {
              conversation_id: "conv-902",
              unread_count: "NaN",
            },
          ],
        },
      },
    });
    expect(nanUnifiedResult.events).toEqual([]);
    expect(nanUnifiedResult.diagnostics.length).toBeGreaterThan(0);

    const nanDomResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/webchat/conversations",
      chatUnreadCount: "NaN",
    });
    expect(nanDomResult.events).toEqual([]);
    expect(nanDomResult.diagnostics.length).toBeGreaterThan(0);

    const emptyChatResult = parseIncomingChatPayload({
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
      body: {
        buyer_name: "anon_buyer",
      },
    });
    expect(emptyChatResult.events).toEqual([]);

    const zeroUnreadNoConvResult = parseIncomingChatPayload({
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
      body: {
        conversation_id: "   ",
        unread_count: 0,
      },
    });
    expect(zeroUnreadNoConvResult.events).toEqual([]);

    const negativeDomResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/webchat/conversations",
      chatUnreadCount: -1,
    });
    expect(negativeDomResult.events).toEqual([]);
    expect(negativeDomResult.diagnostics.length).toBeGreaterThan(0);
  });

  it("[EDGE-CHAT-01] ignores seller-sent messages and 3 -> 1 unread drops while updating baseline downward so 1 -> 2 emits unreadDelta: 1", () => {
    const chatState = createChatUnreadState(3);

    const sellerMessageResult = parseInterceptedPayload(
      {
        url: "https://seller.shopee.co.id/webchat/api/v1.2/messages",
        detectedAtMs: 1_732_680_130_000,
        body: {
          conversation_id: "conv-901",
          message_id: "msg-45",
          sender_type: "seller",
          unread_count: 3,
        },
      },
      { chatUnreadState: chatState },
    );
    expect(sellerMessageResult.events).toEqual([]);
    expect(chatState.unreadCount).toBe(3);

    const dropResult = parseIncomingChatPayload(
      {
        url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
        detectedAtMs: 1_732_680_135_000,
        body: {
          conversation_id: "conv-901",
          sender_type: "buyer",
          buyer_name: "budi_shopper",
          unread_count: 1,
        },
      },
      { chatUnreadState: chatState },
    );
    expect(dropResult.events).toEqual([]);
    expect(dropResult.trackedUnreadCount).toBe(1);
    expect(chatState.unreadCount).toBe(1);

    const riseResult = parseInterceptedPayload(
      {
        url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
        detectedAtMs: 1_732_680_140_000,
        body: {
          conversation_id: "conv-901",
          message_id: "msg-46",
          sender_type: "buyer",
          buyer_name: "budi_shopper",
          unread_count: 2,
        },
      },
      { chatUnreadState: chatState },
    );
    expect(riseResult.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.co.id",
        conversationId: "conv-901",
        messageId: "msg-46",
        buyerName: "budi_shopper",
        unreadCount: 2,
        unreadDelta: 1,
        detectedAtMs: 1_732_680_140_000,
        detectionSource: "network-intercept",
      },
    ]);
    expect(riseResult.trackedUnreadCount).toBe(2);
    expect(chatState.unreadCount).toBe(2);
  });

  it("[EDGE-CHAT-01] tracks downward baseline across DOM fallback snapshots (3 -> 1 -> 2)", () => {
    const dropDom = parseDomFallbackSnapshot(
      {
        url: "https://seller.shopee.co.id/webchat/conversations",
        detectedAtMs: 1_732_680_150_000,
        chatUnreadCount: 1,
      },
      { previousUnreadCount: 3 },
    );
    expect(dropDom.events).toEqual([]);
    expect(dropDom.trackedUnreadCount).toBe(1);

    const riseDom = parseDomFallbackSnapshot(
      {
        url: "https://seller.shopee.co.id/webchat/conversations",
        detectedAtMs: 1_732_680_155_000,
        chatUnreadCount: 2,
      },
      { previousUnreadCount: dropDom.trackedUnreadCount },
    );
    expect(riseDom.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.co.id",
        unreadCount: 2,
        unreadDelta: 1,
        detectedAtMs: 1_732_680_155_000,
        detectionSource: "dom-fallback",
      },
    ]);
    expect(riseDom.trackedUnreadCount).toBe(2);
  });

  it("[CHAT-02] filters excluded categories in mixed arrays while preserving valid buyer conversations and aggregate unread counts", () => {
    const chatState = createChatUnreadState(3);
    const result = parseInterceptedPayload(
      {
        url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
        detectedAtMs: 1_732_680_160_000,
        body: {
          data: {
            conversations: [
              {
                conversation_id: "promo-1",
                category: "promotion",
                unread_count: 10,
              },
              {
                conversation_id: "conv-1",
                sender_type: "buyer",
                buyer_name: "budi_shopper",
                unread_count: 2,
              },
              {
                conversation_id: "conv-2",
                sender_type: "buyer",
                buyer_name: "siti_buyer",
                unread_count: 2,
              },
            ],
          },
        },
      },
      { chatUnreadState: chatState },
    );

    expect(result.events).toEqual([
      {
        kind: "incoming-chat",
        regionId: "seller.shopee.co.id",
        conversationId: "conv-1",
        buyerName: "budi_shopper",
        unreadCount: 4,
        unreadDelta: 1,
        detectedAtMs: 1_732_680_160_000,
        detectionSource: "network-intercept",
      },
    ]);
    expect(chatState.unreadCount).toBe(4);
  });
});
