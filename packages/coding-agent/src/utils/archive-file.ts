/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-FileCopyrightText: Copyright (c) 2026 Peter KC
 * SPDX-License-Identifier: MIT
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function requireDirectory(path: string, label: string): void {
	const stats = lstatSync(path);
	if (!stats.isDirectory() || stats.isSymbolicLink()) {
		throw new Error(`${label} directory is not a regular directory: ${path}`);
	}
}

export function ensureArchiveDirectory(path: string, label: string): void {
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if (!hasCode(error, "EEXIST")) throw error;
	}
	requireDirectory(path, label);
}

export function writeArchiveFile(filePath: string, tempPath: string, text: string): void {
	const fd = openSync(tempPath, CREATE_FLAGS, 0o600);
	let tempExists = true;
	try {
		try {
			writeFileSync(fd, text, { encoding: "utf8" });
		} finally {
			closeSync(fd);
		}
		renameSync(tempPath, filePath);
		tempExists = false;
	} finally {
		if (tempExists) unlinkSync(tempPath);
	}
}
