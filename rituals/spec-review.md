---
id: spec-review
title: Spec review
role: Architect
description: Review a spec section by section — diff, read, discuss, decide
allowedTools: get_my_work, get_review_queue, get_review, get_spec, get_spec_outline, get_spec_section, diff_spec, list_comments, list_notifications, search, add_comment, defer_review_item, decide_review, approve_spec
---

## 1. Open the queue
say: What needs me?
tools: get_my_work, get_review_queue
exit: You have said what is waiting and proposed a first item.

## 2. Pick a spec
say: Start with the first one
tools: get_spec, get_review, get_spec_outline
exit: One spec is in focus with its version and review state.

## 3. See what changed
say: What changed since I approved it?
tools: diff_spec
exit: You have named the sections added, changed or removed since the last decision.

## 4. Read a section
say: Read me the rollout section
tools: get_spec_outline, get_spec_section
exit: The section has been read aloud and its open comments noted.

## 5. Check the discussion
say: What was the last reply on it?
tools: list_comments, list_notifications
exit: The latest reply or comment has been read back.

## 6. Decide
say: Approve it
tools: approve_spec, decide_review, defer_review_item
exit: The decision is read back, confirmed with a spoken yes, and recorded — or the item is deferred.
