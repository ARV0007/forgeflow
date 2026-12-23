package com.forgeflow.workspace;

/** What a caller is trying to do to a project. */
public enum Permission {
    /** See it: its files, its versions, its previews. */
    READ,
    /** See how it was made: chats, what the agent remembered, approvals. Members only, never "public". */
    CONVERSATION,
    /** Change what's in it: generate, chat, build, preview. */
    WRITE,
    /** Change the project itself: rename, delete, publish, manage members. */
    ADMIN
}
