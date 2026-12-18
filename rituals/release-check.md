---
id: release-check
title: Release check
role: Eng manager
description: What ships, what's unreviewed, and the approvals still waiting
allowedTools: get_my_work, get_review_queue, get_review, get_spec, get_code_plan, diff_spec, approve_spec, decide_review
---

## 1. Release readiness
say: Release readiness
tools: get_my_work
exit: The release readiness panel has been summarised.

## 2. Plans at risk
say: Show me the plans at risk
tools: get_my_work
exit: At-risk plans have been named with their deadlines.

## 3. Merged but not shipped
say: Merged not shipped
tools: get_my_work
exit: Work that is merged but not shipped has been listed.

## 4. Approvals waiting
say: Review queue
tools: get_review_queue
exit: The reviews waiting on your approval have been read.

## 5. Decide
say: Approve it
tools: approve_spec, decide_review
exit: One decision is read back, confirmed and recorded.
