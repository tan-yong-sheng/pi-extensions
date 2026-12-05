import { describe, expect, test } from "bun:test";
import { consumerCommandWord } from "./heredoc-consumer.ts";
import { splitWords } from "./shell-tokenize.ts";

/** The consumer of the command line `text`, decoded the way the tokenizer
 * decodes it before the heredoc consumer is asked. */
const consumer = (text: string): string => consumerCommandWord(splitWords(text));

describe("consumerCommandWord — plain commands", () => {
	test("names the command itself", () => {
		expect(consumer("bash")).toBe("bash");
		expect(consumer("cat > out.txt")).toBe("cat");
		expect(consumer("python3")).toBe("python3");
	});

	test("skips leading assignments and earlier redirections", () => {
		expect(consumer("GIT_DIR=x bash > f")).toBe("bash");
		expect(consumer("A=1 B=2 sh")).toBe("sh");
	});
});

describe("consumerCommandWord — prefix wrappers", () => {
	test("unwraps sudo/doas/env/nice/time/exec with their value flags", () => {
		expect(consumer("sudo bash")).toBe("bash");
		expect(consumer("sudo -u root bash")).toBe("bash");
		expect(consumer("doas -u root bash")).toBe("bash");
		expect(consumer("nice -n 5 bash")).toBe("bash");
		expect(consumer("time -f %e bash")).toBe("bash");
		expect(consumer("exec -a name bash")).toBe("bash");
		expect(consumer("ionice -c 2 bash")).toBe("bash");
		expect(consumer("stdbuf -oL bash")).toBe("bash");
		expect(consumer("command bash")).toBe("bash");
		expect(consumer("nohup bash")).toBe("bash");
	});

	test("unwraps slot wrappers with their positional operands", () => {
		expect(consumer("taskset -c 0 bash")).toBe("bash");
		expect(consumer("taskset 0x3 bash")).toBe("bash");
		expect(consumer("chrt -f 50 bash")).toBe("bash");
	});

	test("env -S re-parses its payload as the command line", () => {
		expect(consumer("env -S bash")).toBe("bash");
		expect(consumer("env -S 'bash foo'")).toBe("bash");
		expect(consumer("env -S'bash -c id'")).toBe("bash");
		expect(consumer("env --split-string=bash")).toBe("bash");
		expect(consumer("env -iS bash")).toBe("bash");
		expect(consumer("env -S '-i bash'")).toBe("bash");
		expect(consumer("env -S 'sudo bash'")).toBe("bash");
		expect(consumer("env FOO=1 bash")).toBe("bash");
		expect(consumer("env -i")).toBe("");
	});
});

describe("consumerCommandWord — rtk wrapper", () => {
	test("unwraps proxy and executor argv forms", () => {
		expect(consumer("rtk bypass bash")).toBe("bash");
		expect(consumer("rtk run bash")).toBe("bash");
		expect(consumer("rtk git push")).toBe("git");
		expect(consumer("rtk sudo bash")).toBe("bash");
		expect(consumer("rtk run sudo bash")).toBe("bash");
	});

	test("classifies the -c/--command/--shell payload as the consumer", () => {
		expect(consumer("rtk run -c bash")).toBe("bash");
		expect(consumer("rtk run -c 'bash -c id'")).toBe("bash");
		expect(consumer("rtk run --command=bash")).toBe("bash");
		expect(consumer("rtk run -c 'sudo bash'")).toBe("bash");
		expect(consumer("rtk run -c 'cat'")).toBe("cat");
		expect(consumer("rtk err --shell bash 'bash'")).toBe("bash");
		expect(consumer("rtk err --shell bash 'git push'")).toBe("git");
	});

	test("treats help and version as inert", () => {
		expect(consumer("rtk --help")).toBe("");
		expect(consumer("rtk -V")).toBe("");
		expect(consumer("rtk run --help")).toBe("");
	});

	test("names nothing when rtk has no command", () => {
		expect(consumer("rtk")).toBe("");
		expect(consumer("rtk run")).toBe("");
		expect(consumer("rtk run -c")).toBe("");
	});
});
