import { z } from "zod"

import type { BlackboardRuntime, BlackboardToolEditor } from "../tool_runtime.js"
import { FindingSeverity, SubscriptionPatternType } from "../types.js"

export function registerSubscriptionTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard } = runtime
  editor.add({
      name: "bb_subscribe",
      description:
        "Subscribe to blackboard events matching a pattern. Get notified when findings/tasks matching your criteria are created or updated. Call bb_check_notifications to see what's new.",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        pattern_type: SubscriptionPatternType.describe(
          "What to match: 'topic' (finding topic), 'agent' (source agent), 'status', 'context', 'entity' (finding/task)",
        ),
        pattern_value: z
          .string()
          .min(1)
          .describe(
            "Value to match (e.g., 'security' for topic, 'scanner' for agent, 'finding' for entity)",
          ),
        severity_filter: z
          .array(FindingSeverity)
          .optional()
          .describe("Only notify for these severities (e.g., ['high', 'critical'])"),
        min_confidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Minimum confidence threshold"),
        exclude_self: z
          .boolean()
          .optional()
          .describe("Don't notify on your own actions (default: true)"),
        expires_in_hours: z
          .number()
          .positive()
          .optional()
          .describe("Auto-expire subscription after N hours"),
      }),
      async execute(args) {
        const expiresAt = args.expires_in_hours
          ? new Date(Date.now() + args.expires_in_hours * 60 * 60 * 1000).toISOString()
          : undefined
        const subscription = await blackboard.createSubscription({
          subscriber_id: args.agent_id,
          pattern_type: args.pattern_type,
          pattern_value: args.pattern_value,
          filters: {
            severity: args.severity_filter,
            min_confidence: args.min_confidence,
            exclude_self: args.exclude_self ?? true,
          },
          expires_at: expiresAt,
        })
        return {
          content: `Subscription created: ${subscription.id}
Pattern: ${subscription.pattern_type}:${subscription.pattern_value}
${args.severity_filter?.length ? `Severity filter: ${args.severity_filter.join(", ")}` : ""}
${args.min_confidence !== undefined ? `Min confidence: ${args.min_confidence}` : ""}
${expiresAt ? `Expires: ${expiresAt}` : "No expiration"}

Use bb_check_notifications to see matching events.`,
        }
      },
    })

    editor.add({
      name: "bb_unsubscribe",
      description: "Cancel an active subscription",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        subscription_id: z.string().min(1).describe("The subscription ID to cancel"),
      }),
      async execute(args) {
        const success = await blackboard.cancelSubscription(
          args.agent_id,
          args.subscription_id,
        )
        return {
          content: success
            ? `Subscription ${args.subscription_id} cancelled.`
            : `Failed to cancel subscription ${args.subscription_id}. It may not exist or is already cancelled.`,
        }
      },
    })

    editor.add({
      name: "bb_list_subscriptions",
      description: "List your active subscriptions",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
      }),
      async execute(args) {
        const subscriptions = await blackboard.listSubscriptions(args.agent_id)
        if (subscriptions.length === 0) return { content: "No active subscriptions." }
        return {
          content: subscriptions
            .map(
              (subscription) =>
                `[${subscription.id}] ${subscription.pattern_type}:${subscription.pattern_value}
  Created: ${subscription.created_at}${subscription.expires_at ? ` | Expires: ${subscription.expires_at}` : ""}
  ${subscription.filters?.severity?.length ? `Severity: ${subscription.filters.severity.join(", ")}` : ""}`,
            )
            .join("\n\n"),
        }
      },
    })

    editor.add({
      name: "bb_check_notifications",
      description:
        "Check your notification mailbox for new events. Call this at the start of each turn to see what other agents have posted that matches your subscriptions.",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max notifications to return (default: 10)"),
        mark_as_read: z
          .boolean()
          .optional()
          .describe("Mark returned notifications as read (default: false)"),
      }),
      async execute(args) {
        const notifications = await blackboard.getUnreadNotifications(
          args.agent_id,
          args.limit ?? 10,
        )
        if (notifications.length === 0) return { content: "No new notifications." }
        if (args.mark_as_read) {
          for (const notification of notifications) {
            await blackboard.markNotificationRead(args.agent_id, notification.id)
          }
        }
        const output = notifications.map((notification) => {
          const severityStr = notification.summary.severity
            ? ` (${notification.summary.severity})`
            : ""
          return `[${notification.id}] ${notification.event_type}: ${notification.summary.title}${severityStr}
  Source: ${notification.source_type}/${notification.source_id} by ${notification.source_agent_id}
  ${notification.summary.topic ? `Topic: ${notification.summary.topic} | ` : ""}Time: ${notification.created_at}`
        })
        return {
          content: `## ${notifications.length} New Notification${notifications.length > 1 ? "s" : ""}

${output.join("\n\n")}${args.mark_as_read ? "\n\n(Marked as read)" : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_notification_count",
      description: "Quick count of unread notifications without fetching details",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
      }),
      async execute(args) {
        const counts = await blackboard.getNotificationCount(args.agent_id)
        return { content: `Unread: ${counts.unread} | Total: ${counts.total}` }
      },
    })

    editor.add({
      name: "bb_mark_notification_read",
      description: "Mark a specific notification as read",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        notification_id: z
          .string()
          .min(1)
          .describe("The notification ID to mark as read"),
      }),
      async execute(args) {
        const success = await blackboard.markNotificationRead(
          args.agent_id,
          args.notification_id,
        )
        return {
          content: success
            ? `Notification ${args.notification_id} marked as read.`
            : `Failed to mark notification ${args.notification_id} as read.`,
        }
      },
    })

    editor.add({
      name: "bb_mark_all_read",
      description: "Mark all notifications as read",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
      }),
      async execute(args) {
        const count = await blackboard.markAllNotificationsRead(args.agent_id)
        return {
          content: `Marked ${count} notification${count !== 1 ? "s" : ""} as read.`,
        }
      },
    })

    editor.add({
      name: "bb_dismiss_notification",
      description: "Dismiss a notification permanently (won't show in future queries)",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        notification_id: z
          .string()
          .min(1)
          .describe("The notification ID to dismiss"),
      }),
      async execute(args) {
        const success = await blackboard.dismissNotification(
          args.agent_id,
          args.notification_id,
        )
        return {
          content: success
            ? `Notification ${args.notification_id} dismissed.`
            : `Failed to dismiss notification ${args.notification_id}.`,
        }
      },
    })
}
