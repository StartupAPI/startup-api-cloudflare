# Team & Account Management

## Overview

StartupAPI uses a multi-tenant architecture where users belong to "Accounts". An Account acts as a container for data, subscriptions, and team members, effectively allowing a single user to participate in multiple organizations or workspaces.

## Key Components

### 1. Account Entity

- **Class**: `Account` (`classes/Account.php`)
- **Role**: The primary unit of tenancy and billing.
- **Attributes**:
  - `id`: Unique identifier.
  - `name`: Account name.
  - `plan`: Current subscription plan.
  - `active`: Status flag.

### 2. User-Account Relationship

- **Many-to-Many**: A user can belong to multiple accounts; an account can have multiple users.
- **Roles**:
  - `Account::ROLE_USER` (0): Standard member.
  - `Account::ROLE_ADMIN` (1): Account administrator (can manage billing and users).
- **Context**: Users switch between accounts. `User::getCurrentAccount()` retrieves the active context.

### 3. Invitations

- **Implementation**: `AccountDO` (`invitations` table) and `src/handlers/invitations.ts`.
- **Functionality**: Account admins invite people to their account with a single-use link (7-day expiry). Only a SHA-256 hash of the link's secret is stored.
- **Consent**: Opening the link shows a confirmation page; the invitee joins only by confirming (a CSRF-checked POST). Account admins cannot add users directly.
- **Plan limit**: Invitations require a plan with `max_members` greater than 1 (default 1), and joining stops at `max_members`.
- **System admins** can add members directly (admin API, or the account members API), regardless of the plan limit.
- **Data**: `id`, `token_hash`, `role`, `created_by`, `created_at`, `expires_at`, `used_by`, `used_at`.

## Workflows

- **Creation**: Every new user gets a personal Account by default.
- **Switching**: Users can switch context via the UI (usually top navigation).
- **Membership**: Account admins invite users (see Invitations) and remove members or change roles via the Account Settings page.

## Security

- **Isolation**: Data queries should be scoped to the `current_account` to ensure tenant isolation.
- **Permissions**: Only Account Admins can modify billing settings or plan subscriptions.
