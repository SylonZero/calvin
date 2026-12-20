---
id: release-check
title: Release check
role: Engineering manager
description: What ships, what's unreviewed, and the approvals still waiting
allowedTools: get_my_work, get_review_queue, get_review, get_spec, get_code_plan, diff_spec, approve_spec, decide_review
---

## 1. Release readiness
action: panel
panel: releaseReadiness
tools: get_my_work
exit: The release readiness panel has been summarised.

## 2. Plans at risk
action: panel
panel: plansAtRisk
tools: get_my_work
exit: At-risk plans have been named with their deadlines.

## 3. Merged but not shipped
action: panel
panel: mergedNotShipped
tools: get_my_work
exit: Work that is merged but not shipped has been listed.

## 4. Approvals waiting
action: queue_top
prompt: Which approval should we handle first?
tools: get_review_queue, get_spec, get_code_plan
exit: One review is in focus.

## 5. Decide
action: decide
prompt: Approve it, request changes, or comment?
tools: approve_spec, decide_review
exit: One decision is read back, confirmed and recorded.
