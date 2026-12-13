// 验收模板：按任务类型给一套「机械校验 + 语义评审」的组合，交付（promote-file）放在最后。
// 这里只给模板与拼装，不替调用方执行；模板里的 rubric 是可判的句子，不是「写得好一点」。
export const ACCEPTANCE_TEMPLATES = {
  code: {
    id: 'code',
    title: '代码项目',
    verify: { expect: { minChars: 1, notContainsAny: ['<<<<<<<', '>>>>>>>', 'TODO', 'FIXME'] } },
    rubric: [
      '改动后的代码能直接运行，没有语法错误',
      '没有残留的冲突标记、调试输出或占位实现',
      '错误处理与边界条件明确，失败时不会静默吞掉',
      '没有引入新的第三方依赖（除非任务明确要求）',
      '与现有代码风格一致，命名能看懂',
    ],
  },
  literature: {
    id: 'literature',
    title: '文献研究',
    verify: { expect: { minChars: 200 } },
    rubric: [
      '每条结论都能在给出的材料里找到出处',
      '区分了材料原文、作者推断与本次工作的判断',
      '没有编造文献、页码或引文',
      '不同来源冲突时说明了取舍理由',
      '口径与用户给的验收标准一致',
    ],
  },
  data: {
    id: 'data',
    title: '数据处理',
    verify: { expect: { json: true } },
    rubric: [
      '行数与来源一致，没有静默丢行或重复',
      '字段齐全，单位与类型统一',
      '汇总值能由明细复算出来',
      '异常值与缺失值有明确处理方式',
      '结果文件能被常见工具直接打开',
    ],
  },
  document: {
    id: 'document',
    title: '文档生成',
    verify: { expect: { minChars: 200 } },
    rubric: [
      '首段给出结论，读者不用读到末尾才知道要说什么',
      '依据与数据带来源，不是空泛形容',
      '边界与适用条件写清楚，不夸大',
      '结构统一，标题层级合理',
      '没有错别字、重复段落与模板残留',
    ],
  },
  image: {
    id: 'image',
    title: '图像制作',
    verify: { expect: { minBytes: 1000 } },
    rubric: [
      '主题与用途符合任务要求',
      '画面里没有乱码文字或明显伪影',
      '尺寸与长宽比适合目标场景',
      '配色与风格和给定参考一致',
      '文件能正常打开，格式正确',
    ],
  },
};

export function listAcceptanceTemplates() {
  return Object.values(ACCEPTANCE_TEMPLATES).map((template) => ({
    id: template.id,
    title: template.title,
    checks: Object.keys(template.verify.expect ?? {}),
    rubric: template.rubric,
  }));
}

/**
 * 拼出验收步骤：verify-data（机械）+ judge（语义）。调用方把它们接在成品步骤之后，
 * 再把 promote-file 放在最后——先验收，再交付。
 * subjectRef 例如 '$steps.draft.output.text'；image 这类用 field:'base64'。
 */
export function buildAcceptanceSteps({ type, subjectRef, referenceRef = '', field = 'text', ids = {} } = {}) {
  const template = ACCEPTANCE_TEMPLATES[type];
  if (!template) throw new Error(`ACCEPTANCE_UNKNOWN:${type}（可用：${Object.keys(ACCEPTANCE_TEMPLATES).join('、')}）`);
  if (typeof subjectRef !== 'string' || subjectRef === '') throw new Error('ACCEPTANCE_SUBJECT_REQUIRED:给成品字段引用，例如 $steps.draft.output.text');
  const verifyId = ids.verify ?? 'verify';
  const judgeId = ids.judge ?? 'judge';
  const steps = [
    { id: verifyId, capability: 'verify-data', input: { [field]: subjectRef, expect: template.verify.expect } },
    {
      id: judgeId,
      capability: 'judge',
      input: {
        subject: subjectRef,
        rubric: template.rubric,
        ...(referenceRef !== '' ? { reference: referenceRef } : {}),
      },
    },
  ];
  return { template: template.id, title: template.title, steps };
}
