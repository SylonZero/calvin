---
id: start-a-project
title: Start a project
role: Beginner
description: Register what you are building and set up its first product and assets in CodePlans
allowedTools: list_products, get_product, list_assets, get_asset, create_spec, create_code_plan, create_task, record_design_note
---

## 1. Describe the project
action: project_setup
prompt: Tell me what you are building — a sentence is enough. I will propose a product and its first assets from your repo for you to confirm or edit.
tools: list_products
exit: The project has a name, a repo path and a product to work in.

## 2. Plan the first feature
action: none
prompt: When you are ready, say "start the plan a feature ritual" to draft the first spec and code plan.
tools: list_products
exit: You are ready to plan.
