package io.courier.mobile

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class QuestionAnswersTest {
    private val codex = Turn("codex:local", "demo", "s", "r1", "Hello", "", true, false,
        "请选择", listOf("甲", "乙"), false, freeform = true, turnId = "turn")
    private val form = codex.copy(target = "cursor:uia-test", question = "1. 第一题\n2. 第二题",
        choices = listOf("第 1 题 · A", "第 1 题 · B", "第 2 题 · C", "第 2 题 · D"),
        freeformGroups = listOf(1, 2), freeformGroup = 1)

    @Test fun recoveredCursorQuestionAppearsOnceBeforeAndAfterControlsReturn() {
        val title = "检查已完成，接下来怎么走？"
        val options = listOf("继续", "稍后再说")
        val body = "› 检查\n\n已完成检查。\n\n你是想："
        val preview = (listOf(title) + options).joinToString("\n")
        val hint = "$preview\n\n暂时没连上这份问卷的选项，正在重新读取。"
        val loading = form.copy(text = "$body\n\n$title", question = "", choices = emptyList(), questionHint = hint)
        assertEquals(body, loading.replyBeforeQuestion(loading.text, null))
        assertEquals(body, loading.replyBeforeQuestion("$body\r\n**$title**  \n", null))
        assertEquals(body, loading.replyBeforeQuestion("$body\n\n$preview", null))
        assertEquals("", loading.replyBeforeQuestion(title, null))
        assertEquals(hint, loading.questionHint)
        assertEquals("$body\n\n$title", loading.text)
        val connected = loading.copy(question = title, choices = options, questionHint = "")
        assertEquals(body, connected.replyBeforeQuestion(connected.text, null))
        assertEquals(options, connected.choices)
        val numbered = loading.copy(questionHint = "Cursor 等待回答\n\n1. $title\n  1.1 继续\n\n未能识别完整的 Cursor 问卷，正在重新读取。")
        assertEquals(body, numbered.replyBeforeQuestion(loading.text, null))
    }

    @Test fun unrelatedParagraphsAndOrdinaryNoticesArePreserved() {
        val body = "说明\n\n继续？"
        val placeholder = form.copy(question = "", choices = emptyList(), questionHint = "继续？\n是\n否\n\n请在电脑上展开当前问题。")
        val task = Task("id", form.target, form.session, "test", form.prompt, "继续？\n是\n否", "question", 0, turnId = form.turnId)
        assertEquals("说明", placeholder.replyBeforeQuestion(body, task))
        assertEquals(body, placeholder.replyBeforeQuestion(body, task.copy(turnId = "other")))
        assertEquals(body, placeholder.copy(questionHint = "继续？").replyBeforeQuestion(body, null))
        for (text in listOf("是否继续？", "继续？\n\n另一段", "继续？\n\n继续？\n\n解释")) {
            assertEquals(text, placeholder.replyBeforeQuestion(text, task))
        }
        for (turn in listOf(placeholder.copy(readOnly = true), placeholder.copy(minimized = true),
            placeholder.copy(busy = false), placeholder.copy(cursorApproval = true))) {
            assertEquals(body, turn.replyBeforeQuestion(body, task))
        }
    }

    @Test fun codexKeepsOnlyTheLastChoiceUntilConfirmed() = runBlocking {
        for (async in listOf(false, true)) {
            val card = codex.copy(asyncQuestion = async)
            val sheet = QuestionAnswers(card)
            assertFalse(sheet.ready)
            sheet.choose(0)
            assertTrue(sheet.selected(0))
            sheet.choose(1)
            assertFalse(sheet.selected(0))
            assertTrue(sheet.selected(1))
            sheet.choose(1)
            assertFalse(sheet.ready)
            sheet.fill(null, "我的答案")
            assertEquals("我的答案", sheet.custom(null))
            sheet.choose(1)
            assertNull(sheet.custom(null))
            val sent = mutableListOf<AnswerPick>()
            sheet.submit({ card }) { _, pick -> sent.add(pick); null }
            assertEquals(listOf(AnswerPick(1)), sent)
        }
    }

    @Test fun cursorWritesOnlyConfirmedChoicesAndUsesEachNewRevision() = runBlocking {
        var current = form
        val sheet = QuestionAnswers(form)
        sheet.choose(1)
        sheet.choose(0)
        assertFalse(sheet.ready)
        assertEquals(2, sheet.composerGroup)
        sheet.fill(2, "自填")
        assertTrue(sheet.ready)
        val sequence = mutableListOf<Pair<String, AnswerPick>>()
        sheet.submit({ current }) { before, pick ->
            sequence.add(before.revision to pick)
            current = when (sequence.size) {
                1 -> current.copy(revision = "r2", selected = listOf(0), freeformGroup = 2)
                2 -> current.copy(revision = "r3", customAnswered = listOf(2), freeformGroups = listOf(1), submit = true)
                else -> current.copy(question = "", revision = "r4")
            }
            current
        }
        assertEquals(listOf("r1" to AnswerPick(0), "r2" to AnswerPick(-3, "自填", 2),
            "r3" to AnswerPick(-2)), sequence)
    }

    @Test fun alreadySelectedAnswersAreNotToggledAgain() = runBlocking {
        val ready = form.copy(submit = true, selected = listOf(0, 3))
        val sheet = QuestionAnswers(ready)
        sheet.choose(0)
        assertTrue(sheet.ready)
        val sent = mutableListOf<Int>()
        sheet.submit({ ready }) { _, pick -> sent.add(pick.index); null }
        assertEquals(listOf(-2), sent)
    }

    @Test fun blockedOrIncompleteFormsCannotSend() = runBlocking {
        val sheet = QuestionAnswers(form)
        sheet.fill(3, "没有这道题")
        sheet.choose(0)
        assertFalse(sheet.ready)
        assertNull(sheet.custom(3))
        val error = runCatching { sheet.submit({ form }) { _, _ -> fail("未答完"); null } }.exceptionOrNull()
        assertTrue(error is IllegalStateException)
        val receipt = "请核对后点「提交选择」。"
        assertTrue(showNotice(receipt))
        assertFalse(showNotice(receipt, inConversation = true))
        assertTrue(showNotice("会话已变化，请核对。", inConversation = true))
    }

    @Test fun changedOrUnavailableQuestionSendsNothing() = runBlocking {
        val sheet = QuestionAnswers(form)
        sheet.choose(0)
        sheet.choose(3)
        for (changed in listOf(null, form.copy(session = "other"), form.copy(target = "cursor:uia-other"),
            form.copy(turnId = "other"), form.copy(revision = "later"), form.copy(question = "another"),
            form.copy(readOnly = true), form.copy(questionHidden = true), form.copy(cursorApproval = true),
            form.copy(choices = form.choices.reversed()), form.copy(selected = listOf(2)))) {
            val error = runCatching { sheet.submit({ changed }) { _, _ -> fail("不应发送"); null } }.exceptionOrNull()
            assertTrue(error is IllegalStateException)
        }
    }

    @Test fun stopsAtUnexpectedOrPartialPcResults() = runBlocking {
        val sheet = QuestionAnswers(form)
        sheet.choose(1)
        sheet.choose(3)
        val expected = form.copy(revision = "r2", selected = listOf(1))
        for (changed in listOf(null, form, expected.copy(choices = form.choices.reversed()),
            expected.copy(turnId = "new"), expected.copy(selected = listOf(1, 2)),
            expected.copy(selected = listOf(0)), expected.copy(customAnswered = listOf(2)),
            expected.copy(codexApproval = true))) {
            val sent = mutableListOf<Int>()
            val error = runCatching { sheet.submit({ form }) { _, pick -> sent.add(pick.index); changed } }.exceptionOrNull()
            assertTrue(error is IllegalStateException)
            assertEquals(listOf(1), sent)
        }
    }
}
