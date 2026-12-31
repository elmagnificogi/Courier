# Run with Windows PowerShell. No UIAutomation, user32 or real Cursor session.
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') {
    # Use the same .NET Framework JSON serializer and ScriptIgnore rules as the worker.
    & powershell.exe -NoProfile -NonInteractive -File $PSCommandPath
    if ($LASTEXITCODE) { throw 'Cursor form test failed' }
    return
}
$helper = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'CursorWindow.cs')
function Get-FormSource([string]$Start, [string]$End) {
    $i = $helper.IndexOf($Start, [StringComparison]::Ordinal)
    if ($i -lt 0) { throw "Missing CursorWindow.cs start marker $Start" }
    $j = $helper.IndexOf($End, $i, [StringComparison]::Ordinal)
    if ($j -lt 0) { throw "Missing CursorWindow.cs end marker $End" }
    $helper.Substring($i, $j - $i)
}
$form = Get-FormSource 'const string Form =' 'static readonly JavaScriptSerializer'
$walk = Get-FormSource 'static bool Has(E ' 'static string ReadPrompt('
$question = Get-FormSource 'class Frame {' 'static Frame InspectAgents('
$draft = Get-FormSource 'static string Draft(' 'static T Pattern<T>('
$canFill = Get-FormSource 'static bool CanFill(' 'static void SetEmptyEditor('
$review = Get-FormSource 'static string CommandHash(' 'static Frame Inspect(Host host'
$send = Get-FormSource 'static bool SameDraftContext(' 'class AgentChat {'
$sidebar = Get-FormSource 'class AgentChat {' 'static string ProjectPrefix('
$tests = @'
using System;
using System.Collections.Generic;
using System.Linq;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
#pragma warning disable 0649
public static class CursorFormTest {
    // A fake hash deliberately keeps the raw input to detect accidental
    // serialization of private answer state, even if labels are clean.
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static string Hash(params object[] values) {return Json.Serialize(values);}
    static string Id(E e) {return e==null?"":e.id.ToString();}
    enum ControlType { Group, Text, Button, Edit, ListItem, List }
    class ElementNotAvailableException : Exception {}
    class E {
        static int nextId;
        public readonly int id=++nextId;
        public E Cached { get { return this; } }
        public E Current { get {
            if(ClassName=="removed")throw new ElementNotAvailableException();
            return this;
        } }
        public ControlType ControlType;
        public string Name="", ClassName="";
        public bool IsOffscreen, IsPassword, IsEnabled=true;
        public ValuePattern Value;
        public List<E> CachedChildren=new List<E>();
        public E(string css, params E[] children) { ClassName=css; CachedChildren.AddRange(children); }
    }
    enum ToggleState { Off, On }
    class SelectionItemPattern {
        public static object Pattern;
        public SelectionItemPattern Current;
        public bool IsSelected;
    }
    class TogglePattern {
        public static object Pattern;
        public TogglePattern Current;
        public ToggleState ToggleState;
    }
    class ValuePattern {
        public static readonly object Pattern = new object();
        public ValuePattern Current {get {return this;}}
        public bool IsReadOnly;
        public string Value="";
    }
    static T Pattern<T>(E e,object p) where T:class {
        if(e.IsPassword)throw new Exception("Attempted to inspect a password");
        return p==ValuePattern.Pattern ? e.Value as T : null;
    }
    class Host { public bool agentWindow=true; public int handle,pid; }
    class Request { public string text="hello",stoppedPrompt; public bool submitAttempted; }
    class Automation { public static bool Compare(E a, E b) {return a==b;} }
    class Thread { public static void Sleep(int n) {} }
    static Func<Frame> sample;
    static int clicks,writes;
    static Frame Inspect(Host h) { return sample(); }
    static void Fill(Host h, Frame f, string text, int slot, string old) { writes++; }
    static string Value(E field) { return field.Value.Value; }
    static void Invoke(E button) { clicks++; }
    static void Require(bool ok,string msg) { if(!ok)throw new InvalidOperationException(msg); }
    static bool Valid(int handle,int pid) { return true; }
    static bool IsIconic(int handle) { return false; }
    // PRODUCTION_CODE
    static void TestSubmit() {
        foreach (var mode in new[]{"slow","missing","changed","tab","consumed","disabled","replaced","redraw"}) {
            int reads=0;
            clicks=writes=0;
            var request=new Request();
            var editor=Field();
            editor.Value.Value=request.text;
            var original=new Frame{available=true,tabId="A",stamp="original",editor=editor};
            sample=delegate {
                reads++;
                var frame=new Frame{available=true,tabId="A",stamp="original",editor=editor};
                if(reads>=3) {
                    if(mode=="changed")editor.Value.Value="changed draft";
                    if(mode=="tab")frame.tabId="B";
                    if(mode=="consumed"){editor.Value.Value="";frame.messageKey="fresh";}
                    if(mode=="redraw"&&clicks>0)throw new ElementNotAvailableException();
                    if(mode!="missing")frame.run=new E(mode=="replaced"&&reads==3?"removed":"send"){IsEnabled=mode!="disabled"};
                }
                return frame;
            };
            try {
                var result=SubmitDraft(new Host(),original,request);
                Check(mode!="changed"&&mode!="tab","Changed input was accepted");
                Check(result.pendingDraft==(mode=="missing"||mode=="disabled"),"Incorrect draft status");
            } catch(InvalidOperationException) {Check(mode=="changed"||mode=="tab","Unexpected rejection");}
            Check(reads>=3 && reads<=14 && writes==1 && clicks==(mode=="slow"||mode=="replaced"||mode=="redraw"?1:0) &&
                request.submitAttempted==(clicks==1),"Submission bounds "+mode);
        }
        Console.WriteLine("PASS: delayed, disabled, replaced, missing and consumed draft; redraw, changed tab/draft; at most one click");
    }
    static E Text(string value) { return new E("") {ControlType=ControlType.Text,Name=value}; }
    static E Field() {return new E(Form+"-freeform-input"){ControlType=ControlType.Edit,Value=new ValuePattern()};}
    static Frame Inspect(E form) {
        var frame=new Frame{available=true,tabId="same",prompt="prompt",messageKey="turn"};
        Questionnaire(frame,form);
        return frame;
    }
    static void Check(bool ok,string message) { if(!ok)throw new Exception(message); }
    static void TestAgentQueue() {
        var pill=new E("ui-pill"){ControlType=ControlType.Button,Name="Queued 2"};
        var action=new E("ui-button",Text("Remove")){ControlType=ControlType.Button};
        var row=new E("row",Text("same"),action){ControlType=ControlType.ListItem,Name="same"};
        var second=new E("row",Text("same")){ControlType=ControlType.ListItem,Name="same"};
        var list=new E("rows",row,second){ControlType=ControlType.List,Name="Queued messages"};
        var f=new Frame();
        AgentQueue(f,Shown(new E("root",Text("Queued 11"),pill,list)).ToList());
        Check(f.queueCount==2&&f.queueLabels.SequenceEqual(new[]{"same","same"}),"queue order and identical items");
        Check(!Json.Serialize(f).Contains("Remove"),"never include actions");
        f=new Frame();
        AgentQueue(f,new List<E>{pill,Text("Queued 3")});
        Check(f.queueCount==2&&f.queueLabels.Length==0,"collapsed queue");
        pill.Name="Queued 1";f=new Frame();
        AgentQueue(f,new List<E>{pill,list});
        Check(f.queueCount==1&&f.queueLabels.Length==0,"partial redraw");
        f=new Frame{sidebarRoot=new E("ui-sidebar",pill)};
        AgentQueue(f,new List<E>{pill,list},new E("transcript",list));
        Check(f.queueCount==0,"ignore same-name sidebar and transcript controls");
        list.Name="Other";f=new Frame();
        AgentQueue(f,new List<E>{list,Text("Queued 2"),action});
        Check(f.queueCount==0,"ignore unrelated list and chat text");
        var legacy=new E("composer-toolbar-queue-item-list",new E("composer-toolbar-queue-item",Text("first"),action),
            new E("composer-toolbar-queue-item",new E("draft"){ControlType=ControlType.Edit,Name="private"}));
        AgentQueue(f,new List<E>{legacy});
        Check(f.queueLabels.SequenceEqual(new[]{"first",""}),"legacy queue and private draft");
        Console.WriteLine("PASS: Agents queue pill, options, repeated items, stale counts and draft isolation");
        var header=new E("composer-toolbar-section-header",new E("composer-toolbar-section-header-label",Text("2 Queued Messages")));
        var unrelated=new E("virtualized-composer-messages-row",header,legacy);
        var draft=new E("aislash-editor-input",header,legacy);
        f=new Frame();
        IdeQueue(f,new E("composer-bar",unrelated,draft,Text("4 Queued")));
        Check(f.queueCount==0,"ignore IDE transcript and draft");
        f=new Frame();
        IdeQueue(f,new E("composer-bar",header));
        Check(f.queueCount==2&&f.queueLabels.Length==0&&f.queueButton==header,"IDE folded header");
        var firstList=new E("composer-toolbar-queue-item-list",
            new E("composer-toolbar-queue-item",new E("composer-toolbar-queue-item-indicator",Text("1")),Text("first"),Text("part"),action));
        var secondList=new E("composer-toolbar-queue-item-list",new E("composer-toolbar-queue-item editing",Text("private")));
        f=new Frame();
        IdeQueue(f,new E("composer-bar",unrelated,draft,header,firstList,secondList));
        Check(f.queueCount==2&&f.queueLabels.SequenceEqual(new[]{"first part",""}),"IDE split queues, actions, editing");
        f=new Frame();
        IdeQueue(f,new E("composer-bar",header,firstList));
        Check(f.queueCount==2&&f.queueLabels.Length==0,"IDE partial redraw");
        foreach(var title in new[]{"1 Queued Message","1 Queued","\u5df2\u6392\u961f 1 \u6761\u6d88\u606f","1 \u6761\u6d88\u606f\u5df2\u6392\u961f"}) {
            f=new Frame();
            IdeQueue(f,new E("composer-bar",new E("composer-toolbar-section-header-label",Text(title))));
            Check(f.queueCount==1,"IDE title "+title);
        }
        var option=new E("option"){ControlType=ControlType.ListItem,Name="accessible"};
        f=new Frame();
        IdeQueue(f,new E("composer-bar",new E("list",option){ControlType=ControlType.List,Name="Queued messages"}));
        Check(f.queueCount==1&&f.queueLabels.SequenceEqual(new[]{"accessible"}),"IDE accessible labels without CSS");
        Console.WriteLine("PASS: Cursor IDE expanded, collapsed, split sections, accessible labels, editing and isolation");
    }
    static void TestProjectChats() {
        var headerButton=new E("ui-sidebar-menu-button-trigger"){Name="Project",ControlType=ControlType.Button};
        var header=new E("ui-sidebar-section-head",headerButton);
        var chat=new E("ui-sidebar-menu-button-trigger",new E("ui-sidebar-menu-button-label",Text("Chat"))){
            Name="Chat",ControlType=ControlType.Button};
        var item=new E("ui-sidebar-menu-item",chat,new E("ui-icon-button"){Name="Archive",ControlType=ControlType.Button}){ControlType=ControlType.ListItem};
        var placeholder=new E("ui-sidebar-menu-item",Text("No chats")){ControlType=ControlType.ListItem};
        var section=new E("ui-sidebar-section",header,item,placeholder);
        Check(ProjectHeader(section)==headerButton,"Sidebar project header");
        var row=ProjectChats(section,"a","Project").Single();
        Check(row.title=="Chat"&&row.trigger==chat&&row.project=="Project"&&!Json.Serialize(row).Contains("trigger"),
            "Only the chat trigger is selectable");
        Check(ProjectChats(section,"b","Other").Single().key!=row.key,"Scope chat to project");
        chat.Name="Changed";
        Check(!ProjectChats(section,"a","Project").Any(),"Stale trigger");
        chat.Name="Chat";
        chat.IsEnabled=false;
        Check(!ProjectChats(section,"a","Project").Any(),"Disabled trigger");
        Console.WriteLine("PASS: Agents sidebar chat triggers, project identity and placeholder exclusions");
    }
    public static void Run() {
        TestProjectChats();
        TestAgentQueue();
        TestSubmit();
        Check(ThinkingStatus(new E("composer-thinking", Text("\u6b63\u5728\u601d\u8003\u2026"))),"Chinese thinking state");
        Check(ThinkingStatus(new E("agent-status"){Name="Thinking..."}),"English thinking state");
        Check(!ThinkingStatus(new E("composer-thinking", Text("Thought for 8s"))),"Past thinking must not be active");
        Check(!ThinkingStatus(new E("ui-markdown__paragraph", Text("Thinking..."))),"Ordinary reply is not a status");
        Check(!ThinkingStatus(new E("composer-thinking"){Name="Thinking",IsOffscreen=true}),"Hidden state");
        var usage=new E("transition-colors duration-100 hover:text-[var(--cursor-text-primary)]", Text("Auto: 21% used"));
        var rows=new List<E>{Text("99% used"),new E("composer-context-usage-indicator",Text("80% used")),usage};
        Check(UsageLabel(rows)=="Auto: 21% used","Expected only the usage status bar");
        rows.Add(usage);
        Check(UsageLabel(rows)=="","Ambiguous usage status bars");
        var allow=new E("composer-run-button"){ControlType=ControlType.Button,Name="Run"};
        var deny=new E("composer-skip-button"){ControlType=ControlType.Button,Name="Skip"};
        var source=new E("code",Text("git status"),Text("git diff"));
        var native=new E("tool-call-wrapper",source,allow,deny);
        var bar=new E("composer-bar",native);
        var digest=CommandHash("git status\r\ngit diff");
        Func<string,Frame> verify=(hash)=>{
            var frame=new Frame{available=true,tabId="tab"};
            TerminalReview(frame,bar,hash);
            return frame;
        };
        var match=verify(digest);
        Check(match.reviewKey!=null&&match.allowOnce==allow&&match.skipOnce==deny,"Native review not recognized");
        Check(verify(CommandHash("git status\ngit diff --stat")).reviewKey==null,"Command changed");
        allow.Name="Always Allow";
        Check(verify(digest).reviewKey==null,"Persistent approval accepted");
        allow.Name="Run";
        bar.CachedChildren.Add(new E("composer-run-button"){ControlType=ControlType.Button,Name="Run"});
        Check(verify(digest).reviewKey==null,"Ambiguous controls");
        bar.CachedChildren.RemoveAt(1);
        native.ClassName="anysphere-markdown-container-root";
        Check(verify(digest).reviewKey==null,"Untrusted text treated as review");
        native.ClassName="tool-call-wrapper";
        deny.IsOffscreen=true;
        Check(verify(digest).reviewKey==null,"Hidden button accepted");
        Console.WriteLine("PASS: exact Cursor terminal review in fake controls only");
        // Cursor's React shell card has an isolated prompt prefix and a
        // zero-height newline between highlighted command lines.
        var run=new E("ui-button ui-shell-tool-call__run-btn"){ControlType=ControlType.Button,Name="Run"};
        var skip=new E("ui-button ui-shell-tool-call__skip-btn"){ControlType=ControlType.Button,Name="Skip"};
        var newline=Text("\n");
        newline.IsOffscreen=true;
        var last=Text("diff");
        var script=new E("",Text("$"),Text(" "),Text("git"),Text(" "),Text("status"),newline,
            Text("git"),Text(" "),last){ControlType=ControlType.Text};
        var panel=new E("",Text("Run command"),Text("PowerShell"),script,new E("menu"),skip,run);
        var shellRow=new E("composer-react-virtual-plane-row virtualized-composer-messages-row",new E("",panel));
        var active=new E("run-command-review-active",new E("composer-messages-container",shellRow));
        bar=new E("composer-bar",active);
        var react=verify(digest);
        Check(react.reviewKey!=null&&react.allowOnce==run&&react.skipOnce==skip,"React shell card not matched");
        Check(react.reviewKey==verify(digest).reviewKey,"Unstable shell review");
        Check(verify(CommandHash("git status")).reviewKey==null,"Prefix accepted");
        Check(verify(CommandHash("git statusgit diff")).reviewKey==null,"Newline lost");
        Check(verify(CommandHash("git status\ngit  diff")).reviewKey==null,"Different spacing accepted");
        last.IsOffscreen=true;
        Check(verify(digest).reviewKey==null,"Hidden command content accepted");
        last.IsOffscreen=false;
        last.Name="diff --stat";
        Check(verify(digest).reviewKey==null,"Changed command accepted");
        last.Name="diff";
        skip.ClassName="ui-button";
        Check(verify(digest).reviewKey==null,"Generic Skip accepted");
        skip.ClassName="ui-button composer-skip-button";
        Check(verify(digest).reviewKey==null,"Mixed legacy and shell controls accepted");
        skip.ClassName="ui-button ui-shell-tool-call__skip-btn";
        run.Name="Always Allow";
        Check(verify(digest).reviewKey==null,"Persistent permission accepted");
        run.Name="Run";
        active.ClassName="";
        Check(verify(digest).reviewKey==null,"Inactive card accepted");
        active.ClassName="run-command-review-active";
        panel.CachedChildren.Remove(script);
        shellRow.CachedChildren.Add(script);
        Check(verify(digest).reviewKey==null,"Command from another panel accepted");
        shellRow.CachedChildren.Remove(script);
        panel.CachedChildren.Insert(2,Text("$ git status"));
        Check(verify(CommandHash("git status")).reviewKey!=null,"Single-line command not matched");
        panel.CachedChildren.Add(new E("allowlist-toggle selected"));
        Check(verify(CommandHash("git status")).reviewKey==null,"Selected allowlist option accepted");
        Console.WriteLine("PASS: React shell card, exact multiline command, native sibling controls and inactive cases");
        var box=new E(Form+"-scroll-container");
        var ok=new E("composer-run-button"){ControlType=ControlType.Button,Name="\u63d0\u4ea4\u7b54\u6848"};
        var form=new E(Form,box,ok);
        var presets=new List<E>();
        var fields=new[]{Field(),Field()};
        var others=fields.Select(field=>new E(Form+"-option "+Form+"-option-freeform",Text("Other"),field)).ToArray();
        var titles=new[]{Text("First"),Text("Second")};
        for(int group=0;group<2;group++) {
            var row=new E("",new E(Form+"-question-number",Text((group+1).ToString())),titles[group]);
            box.CachedChildren.Add(row);
            for(int n=0;n<(group==0?4:3);n++) {
                var preset=new E(Form+"-option",Text("Choice "+n)){ControlType=ControlType.Button};
                row.CachedChildren.Add(preset);
                presets.Add(preset);
            }
            row.CachedChildren.Add(others[group]);
        }
        presets[0].ClassName+=" active";
        presets[0].IsOffscreen=true;
        presets[4].CachedChildren.Clear();
        presets[4].Name="Choice 0";
        var f=Inspect(form);
        Check(f.options.SequenceEqual(presets)&&f.choices.Length==7,"Both preset groups must retain the exact UI nodes");
        Check(f.question.Contains("First")&&f.question.Contains("Second")&&f.choices.Distinct().Count()==7,
            "Missing titles or labels indistinguishable across groups");
        Check(f.fields.SequenceEqual(fields)&&f.freeformGroups.SequenceEqual(new[]{1,2})&&
            f.freeform&&f.freeformGroup==1&&!f.submit&&!f.selected.Any(),"Empty answers must route to the first field");
        Console.WriteLine("PASS: 4+3 presets, focus ignored, matching labels across groups, distinct fields");
        presets[1].ClassName+=" "+Form+"-option-selected";
        f=Inspect(form);
        Check(f.selected.SequenceEqual(new[]{1})&&!f.submit&&f.freeformGroup==2,"First answer must advance to question 2");
        Console.WriteLine("PASS: first answer only");
        presets[6].CachedChildren.Add(new E(Form+"-option-letter-selected"));
        f=Inspect(form);
        Check(f.options.SequenceEqual(presets)&&f.selected.SequenceEqual(new[]{1,6})&&f.ok==ok&&f.submit,
            "Complete form must allow submitting both selections");
        ok.IsEnabled=false;
        Check(!Inspect(form).submit,"Disabled submit button offered");
        ok.IsEnabled=true;
        Console.WriteLine("PASS: both answers, enabled and disabled submit");
        presets[6].CachedChildren.RemoveAt(1);
        var other=others[1];
        var original=other.ClassName;
        var before=Inspect(form);
        const string secret="fixture-do-not-export";
        fields[1].Value.Value=secret;
        f=Inspect(form);
        Check(!f.submit&&!f.customAnswered.Any()&&!f.freeform&&f.freeformGroups.SequenceEqual(new[]{1})&&
            !CanFill(fields[1].Value.Value,null),"Existing unselected draft cannot count or be overwritten");
        Check(!Json.Serialize(f).Contains(secret),"Existing draft leaked into response");
        other.ClassName+=" selected";
        f=Inspect(form);
        Check(f.submit&&f.customAnswered.SequenceEqual(new[]{2})&&f.selected.SequenceEqual(new[]{1})&&
            !f.freeformGroups.Contains(2),"Mixed preset and custom answers not recognized");
        var wire=Json.Serialize(f);
        Check(!wire.Contains(secret)&&!wire.Contains("\"answers\":")&&!wire.Contains("\"fields\":")&&
            wire.Contains("\"customAnswered\":[2]"),"Private answer data in JSON response");
        Console.WriteLine("PASS: custom answer must be selected, mixed submission, existing draft protected and private");

        Check(SameReplyTarget(before,f,1)&&!SameReplyTarget(before,f,0)&&
            !SameReplyTarget(before,f,-1)&&!SameReplyTarget(before,f,2),"Reply scope did not isolate the edited answer");
        other.CachedChildren[1]=Field();
        Check(!SameReplyTarget(before,Inspect(form),1),"Replaced input with identical labels accepted");
        other.CachedChildren[1]=fields[1];
        fields[0].Value.Value="changed";
        Check(!SameReplyTarget(before,Inspect(form),1),"Draft changed in another question");
        fields[0].Value.Value="";
        presets[1].ClassName=Form+"-option";
        Check(!SameReplyTarget(before,Inspect(form),1),"Preset changed in another question");
        Check(!SameReplyTarget(f,Inspect(new E(Form,box,ok)),0),"Replacement form accepted");
        Check(Inspect(form).freeformGroup==1,"Second answer first must leave the first input available");
        others[0].ClassName+=" selected";
        fields[0].Value.Value="another answer";
        f=Inspect(form);
        Check(f.submit&&f.customAnswered.SequenceEqual(new[]{1,2})&&!f.freeformGroups.Any()&&
            !Json.Serialize(f).Contains("another answer"),"Expected two private custom answers");
        fields[0].Value.Value="";
        others[0].ClassName=original;
        Console.WriteLine("PASS: reply target checks, answering out of order and both custom answers");

        fields[1].Value.Value="   ";
        f=Inspect(form);
        Check(!f.submit&&!f.customAnswered.Any()&&!f.freeformGroups.Contains(2),"Whitespace is neither empty nor an answer");
        fields[1].Value.Value="";
        Check(!Inspect(form).customAnswered.Any(),"Blank selected field counted");
        other.ClassName=original;
        fields[1].Value.IsReadOnly=true;
        Check(Inspect(form).freeformGroups.SequenceEqual(new[]{1}),"Read-only field offered");
        fields[1].Value.IsReadOnly=false;
        fields[1].IsEnabled=false;
        Check(Inspect(form).freeformGroups.SequenceEqual(new[]{1}),"Disabled field offered");
        fields[1].IsEnabled=true;
        fields[1].IsPassword=true;
        Check(Inspect(form).freeformGroups.SequenceEqual(new[]{1}),"Password field offered");
        fields[1].IsPassword=false;
        Console.WriteLine("PASS: blank, whitespace, read-only, disabled and password fields");
        presets[4].Name="Choice 1";
        f=Inspect(form);
        Check(!f.options.Any()&&!f.submit,"Duplicate labels in a group are ambiguous");
        presets[4].Name="Choice 0";
        var second=box.CachedChildren[1];
        second.CachedChildren.Add(new E(Form+"-option "+Form+"-option-freeform",Field()));
        f=Inspect(form);
        Check(!f.freeform&&!f.submit&&!f.fields.Any(),"Ambiguous custom controls accepted");
        second.CachedChildren.RemoveAt(second.CachedChildren.Count-1);
        Console.WriteLine("PASS: ambiguous labels and inputs rejected");

        presets[1].ClassName+=" selected";
        box.CachedChildren[1]=new E("",new E(Form+"-question-number",Text("2")),titles[1],fields[1]);
        f=Inspect(form);
        Check(f.freeform&&f.freeformGroup==2&&!f.submit&&f.options.Count()==4,"Missing freeform-only group");
        fields[1].Value.Value=secret;
        f=Inspect(form);
        Check(f.submit&&f.customAnswered.SequenceEqual(new[]{2})&&!Json.Serialize(f).Contains(secret),
            "Freeform-only group should not require a radio button");
        box.CachedChildren[1].CachedChildren.Insert(2,presets[4]);
        f=Inspect(form);
        Check(!f.submit&&!f.customAnswered.Any(),"Plain field next to presets cannot imply a selection");
        fields[1].Value.Value="";
        box.CachedChildren[1]=second;
        Console.WriteLine("PASS: freeform-only group and unmarked draft beside presets");
        box.CachedChildren[0].CachedChildren.Remove(titles[0]);
        f=Inspect(form);
        Check(!f.options.Any()&&!f.choices.Any()&&!f.submit&&!f.freeform,"Missing title must not shift question mapping");
        Console.WriteLine("PASS: incomplete form is read-only");
        box.CachedChildren.RemoveAt(0);
        f=Inspect(form);
        Check(f.freeform&&f.freeformGroup==1&&f.fields.Single()==fields[1]&&f.options.SequenceEqual(presets.Skip(4)),
            "Single question should retain its own freeform field");
        fields[1].Value.Value=secret;
        Check(!Inspect(form).submit&&!Inspect(form).freeform,"Single unselected draft was treated as complete");
        other.ClassName+=" selected";
        f=Inspect(form);
        Check(f.submit&&f.customAnswered.SequenceEqual(new[]{1})&&!Json.Serialize(f).Contains(secret),
            "Single answer did not pass privacy or completion checks");
        Console.WriteLine("PASS: single-question freeform preserved");
    }
}
'@
$source = $tests.Replace('// PRODUCTION_CODE', ($form + $walk + $draft + $canFill + $question + $review + $send + $sidebar))
Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @('System.Core', 'System.Web.Extensions')
[CursorFormTest]::Run()
