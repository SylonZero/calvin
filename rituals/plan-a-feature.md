---
id: plan-a-feature
title: Plan a feature
role: Beginner
description: Turn a feature idea into a draft spec and a code plan with tasks — each write read back and confirmed by you
allowedTools: get_spec, get_spec_outline, list_products, list_assets, create_spec, update_spec, create_code_plan, create_task
---

## 1. Describe the feature
action: none
prompt: Describe the feature — type or paste as much as you like (an error, a wish, a note). I will draft a spec and a code plan for your confirmation.
tools: list_products
exit: You have described the feature.

## 2. Draft and confirm the spec
action: none
prompt: Say "draft a spec for this feature" — I will read it back and ask for an explicit yes before creating anything. Specs start as drafts.
tools: create_spec
exit: A draft spec exists in CodePlans.

## 3. Draft and confirm the code plan
action: none
prompt: Say "create a code plan for this spec" — I will read back the plan and its tasks and ask for a yes.
tools: create_code_plan, create_task
exit: A draft code plan with tasks exists and targets the right assets.
