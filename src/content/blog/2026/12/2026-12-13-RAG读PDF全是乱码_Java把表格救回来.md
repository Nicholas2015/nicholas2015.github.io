---
title: RAG读PDF全是乱码_Java把表格救回来
date: 2026-12-13 14:44:55
tags: ["RAG", "Java", "LangChain4j", "PDF解析"]
categories: ai
---

# RAG读PDF全是乱码_Java把表格救回来

> 客服知识库里塞了 300 页产品手册，用户问「保修期多久」，AI 答的却是安装步骤。把解析出来的纯文本打印出来一看：双栏文字串成一行，表格压成一坨数字，扫描页干脆一片空白。换模型、改 Prompt 都没用——模型没毛病，是喂进去的料本来就碎了。这篇只解决一件事：在 Java 里把 PDF 解析成干净、有顺序、能切分的文本。

## 一、RAG 答不准？先看解析出来的文本长什么样

RAG 效果差，九成的排查顺序是错的。大家先怀疑 embedding 模型不够强，再怀疑切片太大太小，最后怀疑大模型幻觉。真正该看的第一现场，是文档解析之后的纯文本。

我见过一份典型的崩坏样本。一份双栏排版的产品手册，解析结果是：

```text
保修期为自购买之日起 12 个月。更换滤芯前请先断电，按住卡扣向外拉出滤芯仓。
```

这句话把左栏第一行和右栏第一行拼在了一起。人读着都别扭，向量模型更不可能把「保修期」和「滤芯」正确分开。检索时命中这一段，大模型只能硬猜。

PDF 进 RAG 之后出问题，通常就三种症状：

- **阅读顺序错乱**：双栏、三栏、侧边栏被按 y 坐标拉平成一行，句子前后不搭。
- **表格塌陷**：一张 5 列 20 行的参数表，变成 100 个数字连在一起，列名和值对不上。
- **扫描件为空**：文件打开看得见字，解析出来 0 个字符，因为那是图片不是文本。

这三种毛病的共同点是：**下游任何环节都救不回来**。切片器再聪明，也没法把已经串行的双栏重新拆开；重排序模型再强，也排不出一个根本不存在的段落。垃圾进，垃圾出，这条老话在 RAG 里格外准。

判断方法很简单，写三行代码把解析结果打印出来，人工读第一页。读完你就知道问题在哪一层。

本文的范围只到「PDF → 结构化文本」这一层。切分策略、混合检索、重排序都不展开，那些是后面的工序。入口不干净，后面全是白忙。

## 二、PDF 解析为什么会碎：坐标、图层和一张图片

要理解解析为什么难，得先接受一个反直觉的事实：**PDF 里没有「段落」，也没有「表格」，只有一堆画字指令。**

你用 Word 写文档，文件里存的是「这是一个标题」「这是一个三列表格」。导出成 PDF 之后，这些语义全没了，剩下的是「在坐标 (72, 700) 用 12 号宋体画『保』字，在 (84, 700) 画『修』字」。谁跟谁是一行、哪几个字属于同一栏、这几列数字构成一张表，PDF 本身一个字都没说。

所以解析器的本质工作，是**反推排版意图**：拿到几百个带坐标的字符，猜出人眼看出来的结构。

### 2.1 文本层和图像层，是两种完全不同的文件

打开 PDF 看得见文字，不代表能提取出文字。这里有两层：

- **文本层**：文件里真有字符编码和字体信息，解析器能直接读出来。
- **图像层**：整页就是一张扫描图，或者拍照转的 PDF，里面只有像素，没有字符。

扫描件必须走 OCR（光学字符识别），把图片里的字认出来。有些扫描 PDF 会额外嵌一层隐形 OCR 文本，看着能选中文字，但质量往往很差，错字率高，直接用反而更坑。

### 2.2 提取出来是乱码，问题常出在字体映射

有些 PDF 提出来是 `(cid:128)` 这种鬼东西，不是编码写错了，是字体里缺 ToUnicode 映射表。PDF 用字体内部的字形编号存字，正常文件会附一张「字形编号 → Unicode」的对照表，缺失时解析器只能拿到编号，还原不出真正的字。

这种文件靠 PDFBox 修不好，务实做法是把它当扫描件处理：渲染成图片，走 OCR。识别率比乱码强得多。

### 2.3 双栏的阅读顺序，要靠 x 坐标上的「空白沟」判断

单栏文档按 y 坐标从上到下排就行。双栏不行：左栏第一行和右栏第一行 y 坐标几乎一样，按 y 排序必然串行。

可靠的做法是先找栏间空白。把页面横向切成 100 个格子，统计每个格子里有没有字符，中间如果出现一段连续空白（通常占页宽 4% 以上），那就是栏间距。有了这条沟，再把每一行按起始 x 坐标分到左栏或右栏，先输出左栏再输出右栏，顺序就对了。

### 2.4 表格没有结构，只能靠坐标聚类还原

PDF 不告诉你哪里是表格。能用的信号只有两个：字符的 x 坐标是否对齐成列，y 坐标是否对齐成行。

思路是：同一行的字符 y 坐标接近，先聚成行；行内相邻字符如果水平间距突然变大（超过一个字宽的两倍），中间大概率是单元格边界，插一个分隔符。这样出来的文本至少保住了列关系：

```text
型号 | 功率 | 保修期
A100 | 1200W | 12 个月
```

比把 `A1001200W12个月` 糊成一团强太多。代价是合并单元格、跨页表格仍然会失真，这部分后面踩坑一节说。

### 2.5 一条能落地的判定流程

实际项目里，不要试图用一种解析器包打天下。按页判断，分三条路走：

| 页面情况 | 处理方式 | 原因 |
| --- | --- | --- |
| 有文本层，单栏 | PDFBox 按行提取 | 最快，结构最准 |
| 有文本层，多栏或含表格 | PDFBox 坐标重构 | 需要判断栏位和单元格边界 |
| 无文本层或字符极少 | 渲染 + OCR | 只有像素，没有别的办法 |
| Word、PPT、HTML | Tika 统一抽取 | Tika 已内置这些格式的解析器 |

判断「字符极少」的阈值别设成 0。很多扫描件会带几个页眉字，字符数不是 0，但正文全是图。按经验，一页有效字符少于 30 个，基本可以判定为扫描页。

## 三、Java 实战：PDFBox + Tika + OCR 完整代码

先给依赖。下面这份 pom 里每个坐标都写了版本号，直接复制能跑。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <groupId>com.example</groupId>
    <artifactId>rag-pdf-ingest</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>21</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>dev.langchain4j</groupId>
                <artifactId>langchain4j-bom</artifactId>
                <version>1.25.0</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <dependency>
            <groupId>org.apache.pdfbox</groupId>
            <artifactId>pdfbox</artifactId>
            <version>3.0.8</version>
        </dependency>
        <dependency>
            <groupId>org.apache.tika</groupId>
            <artifactId>tika-core</artifactId>
            <version>4.3.0</version>
        </dependency>
        <dependency>
            <groupId>org.apache.tika</groupId>
            <artifactId>tika-parsers-standard-package</artifactId>
            <version>4.3.0</version>
        </dependency>
        <dependency>
            <groupId>net.sourceforge.tess4j</groupId>
            <artifactId>tess4j</artifactId>
            <version>5.22.0</version>
        </dependency>
        <dependency>
            <groupId>dev.langchain4j</groupId>
            <artifactId>langchain4j</artifactId>
            <version>1.25.0</version>
        </dependency>
        <dependency>
            <groupId>dev.langchain4j</groupId>
            <artifactId>langchain4j-open-ai</artifactId>
            <version>1.25.0</version>
        </dependency>
        <dependency>
            <groupId>org.slf4j</groupId>
            <artifactId>slf4j-simple</artifactId>
            <version>2.0.17</version>
        </dependency>
    </dependencies>
</project>
```

### 3.1 用 PDFBox 按坐标还原行、表格和双栏

核心思路只有一条：**不要用 PDFTextStripper 默认输出的字符串，先把每个字符的坐标抓下来，自己排版。**

`PDFTextStripper` 提供了一个钩子 `writeString(String, List<TextPosition>)`，每次处理一段文本时会把字符对象交给你。默认实现会按它自己的规则拼字符串，我们重写它，只收集字符，最后统一渲染。

```java
package com.example.rag.parser;

import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.text.PDFTextStripper;
import org.apache.pdfbox.text.TextPosition;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public class PdfLayoutParser {

    public record PageText(int pageNumber, String text, int characterCount) {
    }

    public List<PageText> parse(Path pdf) throws IOException {
        List<PageText> pages = new ArrayList<>();
        try (PDDocument document = Loader.loadPDF(pdf.toFile())) {
            for (int i = 0; i < document.getNumberOfPages(); i++) {
                String text = extractPage(document, i);
                int characters = text.replaceAll("[\\s|]", "").length();
                pages.add(new PageText(i + 1, text, characters));
            }
        }
        return pages;
    }

    private String extractPage(PDDocument document, int pageIndex) throws IOException {
        PositionCollector collector = new PositionCollector();
        collector.setStartPage(pageIndex + 1);
        collector.setEndPage(pageIndex + 1);
        collector.setSortByPosition(true);
        collector.getText(document);
        return collector.render();
    }

    private static final class PositionCollector extends PDFTextStripper {

        private final List<TextPosition> characters = new ArrayList<>();
        private float pageWidth;

        PositionCollector() throws IOException {
            super();
        }

        @Override
        protected void startPage(PDPage page) throws IOException {
            this.pageWidth = page.getMediaBox().getWidth();
            super.startPage(page);
        }

        @Override
        protected void writeString(String text, List<TextPosition> textPositions) {
            characters.addAll(textPositions);
        }

        String render() {
            if (characters.isEmpty()) {
                return "";
            }
            characters.sort(Comparator
                    .comparing(TextPosition::getYDirAdj)
                    .thenComparing(TextPosition::getXDirAdj));

            List<List<TextPosition>> lines = groupIntoLines();
            List<List<List<TextPosition>>> columns = splitColumns(lines);

            StringBuilder out = new StringBuilder();
            for (List<List<TextPosition>> column : columns) {
                for (List<TextPosition> line : column) {
                    String rendered = renderLine(line);
                    if (!rendered.isBlank()) {
                        out.append(rendered).append('\n');
                    }
                }
                out.append('\n');
            }
            return out.toString().strip();
        }

        private List<List<TextPosition>> groupIntoLines() {
            List<List<TextPosition>> lines = new ArrayList<>();
            List<TextPosition> current = new ArrayList<>();
            for (TextPosition character : characters) {
                if (current.isEmpty()) {
                    current.add(character);
                    continue;
                }
                TextPosition anchor = current.get(0);
                float tolerance = Math.max(2f, anchor.getFontSizeInPt() * 0.5f);
                if (Math.abs(character.getYDirAdj() - anchor.getYDirAdj()) <= tolerance) {
                    current.add(character);
                } else {
                    lines.add(current);
                    current = new ArrayList<>();
                    current.add(character);
                }
            }
            if (!current.isEmpty()) {
                lines.add(current);
            }
            for (List<TextPosition> line : lines) {
                line.sort(Comparator.comparing(TextPosition::getXDirAdj));
            }
            return lines;
        }

        private List<List<List<TextPosition>>> splitColumns(List<List<TextPosition>> lines) {
            int bins = 100;
            boolean[] occupied = new boolean[bins];
            for (TextPosition character : characters) {
                int from = Math.max(0,
                        (int) (character.getXDirAdj() / pageWidth * bins));
                int to = Math.min(bins - 1,
                        (int) ((character.getXDirAdj() + character.getWidthDirAdj()) / pageWidth * bins));
                for (int bin = from; bin <= to; bin++) {
                    occupied[bin] = true;
                }
            }

            int gutterStart = -1;
            int gutterLength = 0;
            int runStart = -1;
            for (int bin = 20; bin <= 75; bin++) {
                if (!occupied[bin]) {
                    if (runStart < 0) {
                        runStart = bin;
                    }
                } else if (runStart >= 0) {
                    if (bin - runStart > gutterLength) {
                        gutterLength = bin - runStart;
                        gutterStart = runStart;
                    }
                    runStart = -1;
                }
            }

            List<List<List<TextPosition>>> columns = new ArrayList<>();
            if (gutterLength < 4 || pageWidth <= 0) {
                columns.add(lines);
                return columns;
            }

            float gutterLeft = gutterStart * pageWidth / bins;
            float gutterRight = (gutterStart + gutterLength) * pageWidth / bins;

            List<List<TextPosition>> wide = new ArrayList<>();
            List<List<TextPosition>> left = new ArrayList<>();
            List<List<TextPosition>> right = new ArrayList<>();
            for (List<TextPosition> line : lines) {
                TextPosition first = line.get(0);
                TextPosition last = line.get(line.size() - 1);
                float lineRight = last.getXDirAdj() + last.getWidthDirAdj();
                if (first.getXDirAdj() < gutterLeft && lineRight > gutterRight) {
                    wide.add(line);
                } else if (first.getXDirAdj() < gutterLeft) {
                    left.add(line);
                } else {
                    right.add(line);
                }
            }
            columns.add(wide);
            columns.add(left);
            columns.add(right);
            return columns;
        }

        private String renderLine(List<TextPosition> line) {
            StringBuilder text = new StringBuilder();
            TextPosition previous = null;
            for (TextPosition character : line) {
                String value = character.getUnicode();
                if (value == null || value.isBlank()) {
                    continue;
                }
                if (previous != null) {
                    float gap = character.getXDirAdj()
                            - (previous.getXDirAdj() + previous.getWidthDirAdj());
                    float fontSize = Math.max(1f, character.getFontSizeInPt());
                    if (gap > fontSize * 2.0f) {
                        text.append(" | ");
                    } else if (gap > fontSize * 0.25f
                            && text.length() > 0
                            && text.charAt(text.length() - 1) != ' ') {
                        text.append(' ');
                    }
                }
                text.append(value);
                previous = character;
            }
            return text.toString().replaceAll("[ \\t]+", " ").trim();
        }
    }

    public static void main(String[] args) throws IOException {
        PdfLayoutParser parser = new PdfLayoutParser();
        for (PageText page : parser.parse(Path.of(args[0]))) {
            System.out.printf("===== 第 %d 页（%d 个有效字符）=====%n%s%n%n",
                    page.pageNumber(), page.characterCount(), page.text());
        }
    }
}
```

这几段代码在做什么，按执行顺序说清楚：

- `Loader.loadPDF` 是 PDFBox 3 的新入口，2.x 的 `PDDocument.load` 已经没了。
- `setStartPage` / `setEndPage` 把提取范围锁在单页，避免跨页字符混在一起。
- `groupIntoLines` 用「第一个字符的 y 坐标」当锚点，偏差在半行高以内就算同一行。用字号算容差，比写死 3 像素更耐不同排版。
- `splitColumns` 扫描页宽第 20% 到 75% 的区域，找最长的连续空白。找不到 4 格以上的空白就当单栏，不会误伤。
- `renderLine` 里的 2 倍字宽阈值是分隔符判定。正常字间距远小于一个字宽，突然出现两倍以上的空隙，基本就是单元格缝隙。
- 通栏的行（比如标题）单独放最前面输出，避免被拆进左右栏。

### 3.2 用 Tika 统一处理 Word、PPT、HTML

企业知识库里不可能只有 PDF。Word、PPT、Excel、HTML 各有各的格式，一个个写解析器不现实。Apache Tika 把这件事包了，它按文件头识别类型，自动选解析器。

```java
package com.example.rag.parser;

import org.apache.tika.Tika;
import org.apache.tika.exception.TikaException;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;

public class OfficeDocumentParser {

    private final Tika tika = new Tika();

    public String parse(Path file) throws IOException, TikaException {
        try (InputStream input = Files.newInputStream(file)) {
            return tika.parseToString(input);
        }
    }

    public static void main(String[] args) throws IOException, TikaException {
        OfficeDocumentParser parser = new OfficeDocumentParser();
        System.out.println(parser.parse(Path.of(args[0])));
    }
}
```

Tika 的 `parseToString` 只回纯文本，不保留格式。对 RAG 来说够用，反正后面还要切分。它也能处理 PDF，但用的是默认文本提取，双栏和表格还原能力不如上一节的坐标方案。我的建议是：**PDF 走 PDFBox，其他格式交给 Tika。**

注意 `tika-parsers-standard-package` 这个包体积不小，几十兆。它把 POI、PDFBox 这些解析器都带进来了，别在移动端或者冷启动敏感的场合用。

### 3.3 扫描件兜底：渲染成图再 OCR

扫描件没有文本层，唯一的路是把它渲染成图片，再用 Tesseract 识别。Tess4J 是 Tesseract 的 Java 封装，底层还是原生库，所以机器上得先装 Tesseract 和中文语言包。

```java
package com.example.rag.parser;

import net.sourceforge.tess4j.ITesseract;
import net.sourceforge.tess4j.Tesseract;
import net.sourceforge.tess4j.TesseractException;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.rendering.ImageType;
import org.apache.pdfbox.rendering.PDFRenderer;

import java.awt.image.BufferedImage;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public class ScannedPdfOcr {

    private final ITesseract tesseract;
    private final int dpi;

    public ScannedPdfOcr(Path tessDataDir, String language, int dpi) {
        Tesseract engine = new Tesseract();
        engine.setDatapath(tessDataDir.toString());
        engine.setLanguage(language);
        this.tesseract = engine;
        this.dpi = dpi;
    }

    public List<String> ocr(Path pdf) throws IOException {
        List<String> pages = new ArrayList<>();
        try (PDDocument document = Loader.loadPDF(pdf.toFile())) {
            PDFRenderer renderer = new PDFRenderer(document);
            for (int i = 0; i < document.getNumberOfPages(); i++) {
                BufferedImage image = renderer.renderImageWithDPI(i, dpi, ImageType.GRAY);
                pages.add(recognize(image, i));
            }
        }
        return pages;
    }

    private String recognize(BufferedImage image, int pageIndex) {
        try {
            return tesseract.doOCR(image);
        } catch (TesseractException e) {
            throw new IllegalStateException("第 " + (pageIndex + 1) + " 页 OCR 失败", e);
        }
    }
}
```

几个关键点：

- `renderImageWithDPI(i, dpi, ImageType.GRAY)` 先转灰度再识别，Tesseract 处理灰度图比彩色快，准确率也更稳。
- 300 DPI 是个平衡点。200 以下小字容易糊，600 速度翻几倍，收益很小。
- `setLanguage("chi_sim+eng")` 支持中英混排，中间用加号。语言包路径要指到 `tessdata` 目录本身，不是里面的文件。
- OCR 是整条链路最慢的一环，一页几百毫秒到几秒都可能，取决于 CPU。大批量文档记得放异步队列，别堵住上传接口。

### 3.4 拼成一条入库流水线

三段能力拼起来，就是一个按页决策的读取器：先试文本层，字符太少才走 OCR。

```java
package com.example.rag.parser;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public class HybridPdfReader {

    private static final int MIN_CHARACTERS_PER_PAGE = 30;

    private final PdfLayoutParser layoutParser = new PdfLayoutParser();
    private final ScannedPdfOcr ocr;

    public HybridPdfReader(ScannedPdfOcr ocr) {
        this.ocr = ocr;
    }

    public List<PdfLayoutParser.PageText> read(Path pdf) throws IOException {
        List<PdfLayoutParser.PageText> pages = layoutParser.parse(pdf);

        boolean scanned = pages.stream()
                .allMatch(page -> page.characterCount() < MIN_CHARACTERS_PER_PAGE);
        if (!scanned) {
            return pages;
        }

        List<String> recognized = ocr.ocr(pdf);
        List<PdfLayoutParser.PageText> result = new ArrayList<>();
        for (int i = 0; i < recognized.size(); i++) {
            String text = recognized.get(i);
            result.add(new PdfLayoutParser.PageText(
                    i + 1, text, text.replaceAll("\\s", "").length()));
        }
        return result;
    }
}
```

真实文档经常是混合的：前几页是电子排版，附件是扫描件。按页判断更准确，把 `allMatch` 换成逐页判断、只对空白页走 OCR，成本会低很多。这里为了代码短，先用整份文档的判断。

最后一步交给 LangChain4j。每页一个 `Document`，把来源和页码塞进 metadata，切分按 800 字符、100 字符重叠，然后灌进向量库。

```java
package com.example.rag.ingest;

import com.example.rag.parser.HybridPdfReader;
import com.example.rag.parser.PdfLayoutParser;
import com.example.rag.parser.ScannedPdfOcr;
import dev.langchain4j.data.document.Document;
import dev.langchain4j.data.document.Metadata;
import dev.langchain4j.data.document.splitter.DocumentByParagraphSplitter;
import dev.langchain4j.data.segment.TextSegment;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel;
import dev.langchain4j.store.embedding.EmbeddingStore;
import dev.langchain4j.store.embedding.EmbeddingStoreIngestor;
import dev.langchain4j.store.embedding.inmemory.InMemoryEmbeddingStore;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public class RagIndexer {

    private final EmbeddingStore<TextSegment> store;
    private final EmbeddingModel embeddingModel;

    public RagIndexer(EmbeddingStore<TextSegment> store, String apiKey, String baseUrl) {
        this.store = store;
        this.embeddingModel = OpenAiEmbeddingModel.builder()
                .apiKey(apiKey)
                .baseUrl(baseUrl)
                .modelName("text-embedding-3-small")
                .dimensions(1024)
                .maxRetries(2)
                .build();
    }

    public void index(String sourceName, List<PdfLayoutParser.PageText> pages) {
        List<Document> documents = new ArrayList<>();
        for (PdfLayoutParser.PageText page : pages) {
            if (page.characterCount() == 0) {
                continue;
            }
            Metadata metadata = new Metadata()
                    .put("source", sourceName)
                    .put("page", page.pageNumber());
            documents.add(Document.from(page.text(), metadata));
        }

        EmbeddingStoreIngestor.builder()
                .embeddingModel(embeddingModel)
                .embeddingStore(store)
                .documentSplitter(new DocumentByParagraphSplitter(800, 100))
                .build()
                .ingest(documents);
    }

    public static void main(String[] args) throws IOException {
        Path pdf = Path.of(args[0]);
        ScannedPdfOcr ocr = new ScannedPdfOcr(
                Path.of("/usr/share/tesseract-ocr/5/tessdata"), "chi_sim+eng", 300);
        List<PdfLayoutParser.PageText> pages = new HybridPdfReader(ocr).read(pdf);

        EmbeddingStore<TextSegment> store = new InMemoryEmbeddingStore<>();
        RagIndexer indexer = new RagIndexer(
                store, System.getenv("OPENAI_API_KEY"), "https://api.openai.com/v1");
        indexer.index(pdf.getFileName().toString(), pages);

        System.out.println("索引完成，共 " + pages.size() + " 页");
    }
}
```

`DocumentByParagraphSplitter(800, 100)` 的意思是单段最多 800 字符，相邻段重叠 100 字符。重叠是为了防止一句话被切断后语义断裂。页码写进 metadata，检索命中后能直接告诉用户「出自第 12 页」，这对客服场景很重要。

`InMemoryEmbeddingStore` 只适合演示和测试，生产换成 Redis、Milvus 或 PGVector 的实现，接口都是 `EmbeddingStore`，这段代码不用改。

## 四、踩过的坑和能直接抄的做法

**坑一：以为 setSortByPosition(true) 就万事大吉。**
这个开关只保证按位置排序，它不理解分栏。双栏文档照样串行，必须自己做栏位切分。我第一版就是因为信了它，线上答非所问了半个月。

**坑二：页眉页脚污染检索。**
每页顶部都有公司名和页码，切分后每个 chunk 都带着这些噪声，向量相似度被拉偏。做法是按 y 坐标剔除页面顶部和底部 8% 的区域，再对跨页重复出现的短文本去重。这一步很便宜，收益肉眼可见。

**坑三：表格被当成普通段落切碎。**
用 ` | ` 拼出来的表格，交给按段落切分的切分器，一张 30 行的表会被切成七八段，每段都缺表头。正确做法是给表格块加标记，整块作为一个 `Document`，或者把表头文本拼到每一段前面。

**坑四：扫描件阈值设成 0。**
只判断「字符数等于 0」会漏掉大量文件。扫描件常带几个页眉字，字符数不是 0，正文却全是图。阈值设 30 是我试下来比较稳的值，你可以按文档密度微调。

**坑五：OCR 语言包没装全。**
`setLanguage("chi_sim+eng")` 要求 `chi_sim.traineddata` 和 `eng.traineddata` 都在 `tessdata` 目录里。缺一个直接抛异常，报错信息还很不直观。上线前用一页样张跑通，比线上排障便宜得多。

**坑六：把 OCR 结果当高置信文本。**
OCR 有错字，「12 个月」可能识别成「12 个日」。涉及金额、型号、参数的字段，别只靠 OCR 文本，关键场景加正则校验或人工抽检。

能直接抄的几条实践：

- 解析结果先落一份纯文本快照，出问题能对比，不用重跑整条链路。
- 每页记录字符数和 OCR 标记，方便定位哪一页质量差。
- 入库前做一次空页过滤和页眉去重，比事后调检索参数有效。
- PDFBox 和 Tika 的版本要在 pom 里锁死，这类底层库的默认行为偶尔会变。

## 五、三种方案怎么选

| 方案 | 速度 | 表格还原 | 扫描件 | 额外依赖 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| PDFBox 坐标解析 | 快 | 中等，靠坐标聚类 | 不支持 | 无 | 电子版 PDF，双栏、简单表格 |
| Apache Tika | 快 | 弱 | 不支持 | 包体较大 | Word、PPT、HTML 等办公文档 |
| Tesseract OCR | 慢 | 弱 | 支持 | 需装原生库和语言包 | 扫描件、图片型 PDF |

选型不用二选一，真实项目基本是三段组合：PDF 先用 PDFBox，字符数不够触发 OCR，非 PDF 格式交给 Tika。

如果文档里表格特别多、合并单元格复杂，纯坐标聚类会吃力。这时候可以考虑商用文档解析 API，或者专门的表格识别模型。钱换时间，值不值看文档量。

还有一个容易忽略的成本：OCR 的机器开销。CPU 跑 OCR 很吃核数，文档量大时要么上专用队列，要么用带 GPU 的识别服务。别在 Web 请求线程里直接跑 OCR，接口超时会拖垮整个服务。

## 六、写在最后

RAG 的效果，一半取决于模型，另一半取决于你喂进去的文本有多干净。PDF 解析是最容易被跳过的一步，也是收益最直接的一步。

三个判断记住就够了：

- PDF 里没有结构，只有坐标。解析器干的是反推排版意图的活。
- 双栏靠页宽上的空白沟切，表格靠字符间距插分隔符。
- 字符数少得离谱的页面，别修文本层，直接 OCR。

代码不用一次写全。先按本文的 `PdfLayoutParser` 跑一遍你的文档，把解析结果打印出来读两页。问题会自己浮出来，改哪里也就清楚了。

怎么验收这层改造有没有用？抽 10 页解析结果人工读一遍，重点看双栏有没有串行、表格的列有没有对齐；再拿 20 个真实问题跑检索，对比改造前后的命中率。数字比感觉可靠，也能帮你判断要不要继续往 OCR 和表格识别上投人力。

文 / 会编程的吕洞宾

## 参考资料

- [Apache PDFBox 官方文档](https://pdfbox.apache.org/)
- [Apache Tika 官方文档](https://tika.apache.org/)
- [Tess4J 项目主页](https://github.com/nguyenq/tess4j)
- [Tesseract OCR 官方文档](https://tesseract-ocr.github.io/)
- [LangChain4j RAG 教程](https://docs.langchain4j.dev/tutorials/rag)
