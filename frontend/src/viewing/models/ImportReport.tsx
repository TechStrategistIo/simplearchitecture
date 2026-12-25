import {
  type AddedElementProperty,
  type AddedRelationshipProperty,
  type ChangedPropertyKey,
  type ChangedRelationshipKey,
  edgeTypes,
  nodeTypes,
  type CountsByReasonAndType,
  type JgfValidationResult,
  type LeftOutReferences,
  maxReferences,
  type OefMappingReport,
  type ValidationIssue,
} from '@simplearchitecture/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Icon, type IconName } from '../../icons';
import { EdgeSample, TypeMark } from '../../metamodel-ui';
import { counted, formatNumber } from '../../words';
import { elementPath, type ExplorerSpace } from '../paths';
import { groupIssues, issueInWords, reasonInWords } from './words';

/**
 * The saved model and the space it opens in, so the report can link to its elements. Absent when
 * nothing was saved, or the user has no space that opens a model.
 */
export interface OpensIn {
  modelId: string;
  space: ExplorerSpace;
}

function elementIn(opens: OpensIn, elementId: string): string {
  return elementPath(opens.modelId, elementId, undefined, opens.space);
}

export type SectionKey =
  | 'errors'
  | 'elements'
  | 'relationships'
  | 'functions'
  | 'skipped'
  | 'folded'
  | 'properties'
  | 'new-properties'
  | 'changed-keys'
  | 'references'
  | 'not-imported'
  | 'warnings';

export function sectionId(key: SectionKey): string {
  return `import-section-${key}`;
}

/** Opens a report section, brings it into view and moves focus to its summary. */
export function openSection(key: SectionKey): void {
  const section = document.getElementById(sectionId(key));
  if (!(section instanceof HTMLDetailsElement)) return;
  section.open = true;
  const reduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Not every DOM implements scrollIntoView (test DOMs don't).
  (section as Partial<Pick<HTMLElement, 'scrollIntoView'>>).scrollIntoView?.({
    block: 'nearest',
    behavior: reduced ? 'auto' : 'smooth',
  });
  section.querySelector('summary')?.focus();
}

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function skippedTotal(counts: CountsByReasonAndType): number {
  return sum(Object.values(counts).map((byType) => sum(Object.values(byType))));
}

/** Entries with a count above zero, largest first. */
function nonZeroDescending(counts: Record<string, number>): [string, number][] {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

/** The references an import left out, under all keys. */
function leftOutTotal(changes: readonly LeftOutReferences[]): number {
  return sum(
    changes.map((change) => change.notInModel + change.itself + change.repeated + change.overLimit),
  );
}

/** Reference fields an import removed, left with no element (an empty one among them). */
function removedFields(changes: readonly LeftOutReferences[]): number {
  return sum(changes.map((change) => change.removed));
}

/** The chip's and the section's summary: the references left out, else the fields removed. */
function referencesSummary(leftOut: number, removed: number): string {
  return leftOut > 0
    ? `${counted(leftOut, 'reference')} left out`
    : `${counted(removed, 'empty Reference field')} removed`;
}

interface Chip {
  key: SectionKey;
  icon: IconName;
  text: string;
  warn?: boolean;
}

/** Summary chips for the non-zero parts of the report; each opens its section. */
export function summaryChips(
  report: OefMappingReport | undefined,
  warningCount: number,
  newProperties: readonly AddedRelationshipProperty[] = [],
  changedKeys: readonly ChangedRelationshipKey[] = [],
  changedElementKeys: readonly ChangedPropertyKey[] = [],
  leftOutReferences: readonly LeftOutReferences[] = [],
  newElementProperties: readonly AddedElementProperty[] = [],
): Chip[] {
  const chips: Chip[] = [];
  if (warningCount > 0) {
    chips.push({
      key: 'warnings',
      icon: 'alert',
      text: counted(warningCount, 'warning'),
      warn: true,
    });
  }
  const added = newProperties.length + newElementProperties.length;
  if (added > 0) {
    chips.push({
      key: 'new-properties',
      icon: 'plus',
      text: counted(added, 'new property', 'new properties'),
    });
  }
  const changedCount = changedKeys.length + changedElementKeys.length;
  if (changedCount > 0) {
    chips.push({
      key: 'changed-keys',
      icon: 'alert',
      text: `${counted(changedCount, 'property key')} changed`,
      warn: true,
    });
  }
  const leftOut = leftOutTotal(leftOutReferences);
  const removed = removedFields(leftOutReferences);
  if (leftOut > 0 || removed > 0) {
    chips.push({
      key: 'references',
      icon: 'alert',
      text: referencesSummary(leftOut, removed),
      warn: true,
    });
  }
  if (!report) return chips;
  const elementsSkipped = skippedTotal(report.elements.skipped);
  const relationshipsSkipped = skippedTotal(report.relationships.skipped);
  if (elementsSkipped > 0) {
    chips.push({
      key: 'skipped',
      icon: 'skip',
      text: `${counted(elementsSkipped, 'element')} skipped`,
    });
  }
  if (relationshipsSkipped > 0) {
    chips.push({
      key: 'skipped',
      icon: 'skip',
      text: `${counted(relationshipsSkipped, 'relationship')} skipped`,
    });
  }
  if (report.functions.folded > 0) {
    chips.push({
      key: 'functions',
      icon: 'fn',
      text: `${counted(report.functions.folded, 'function')} folded into ${counted(report.functions.hosts, 'element')}`,
    });
  }
  if (report.relationships.foldedEnds.count > 0) {
    chips.push({
      key: 'folded',
      icon: 'unlink',
      text: `${counted(report.relationships.foldedEnds.count, 'relationship')} lost to folded ends`,
      warn: true,
    });
  }
  return chips;
}

export function ReportChips({ chips }: { chips: Chip[] }) {
  if (chips.length === 0) return null;
  return (
    <div className="chips">
      {chips.map((chip) => (
        <button
          key={chip.text}
          type="button"
          className={chip.warn ? 'rchip warn' : 'rchip'}
          onClick={() => {
            openSection(chip.key);
          }}
        >
          <Icon name={chip.icon} size="sm" />
          {chip.text}
        </button>
      ))}
    </div>
  );
}

function Section(props: {
  id: SectionKey;
  title: string;
  summary: string;
  open?: boolean;
  one?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="sec" id={sectionId(props.id)} open={props.open}>
      <summary>
        <span className="caret">
          <Icon name="chev-right" size="sm" />
        </span>
        <b>{props.title}</b>
        <span className="sum">{props.summary}</span>
      </summary>
      <div className={props.one ? 'sec-body one' : 'sec-body'}>{props.children}</div>
    </details>
  );
}

/** A two-column table of labelled counts. Rows with a zero count are left out. */
function CountTable(props: { caption?: string; rows: [ReactNode, number, string][] }) {
  const rows = props.rows.filter(([, count]) => count > 0);
  if (rows.length === 0) return null;
  return (
    <table className="mini-table">
      {props.caption !== undefined && <caption>{props.caption}</caption>}
      <tbody>
        {rows.map(([label, count, key]) => (
          <tr key={key}>
            <td>{label}</td>
            <td className="n">{formatNumber(count)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Reason → ArchiMate type → count, largest first. */
function SkippedTable({ caption, counts }: { caption: string; counts: CountsByReasonAndType }) {
  const rows = Object.entries(counts)
    .flatMap(([reason, byType]) =>
      Object.entries(byType).map(([type, count]) => ({ reason, type, count })),
    )
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  return (
    <table className="mini-table">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Reason</th>
          <th scope="col">ArchiMate type</th>
          <th scope="col" className="n">
            Count
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? (
          <tr>
            <td colSpan={3} className="muted">
              None
            </td>
          </tr>
        ) : (
          rows.map((row) => (
            <tr key={`${row.reason}|${row.type}`}>
              <td>{reasonInWords(row.reason)}</td>
              <td>{row.type}</td>
              <td className="n">{formatNumber(row.count)}</td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}

/** Issues grouped by code, each group collapsible, with an Open link when the issue names an element. */
export function IssueGroups(props: {
  issues: readonly ValidationIssue[];
  opens?: OpensIn;
  severity: 'error' | 'warning';
  truncated: boolean;
  /** Open the groups by default (errors). */
  open?: boolean;
}) {
  const groups = groupIssues(props.issues);
  return (
    <div>
      {groups.map((group) => (
        <details
          key={group.code}
          className={`warn-group ${props.severity === 'error' ? 'is-error' : ''}`}
          open={props.open === true || groups.length === 1}
        >
          <summary>
            <Icon name="alert" size="sm" />
            {issueInWords(group.code)}
            <span className="count">{formatNumber(group.issues.length)}</span>
          </summary>
          <ul>
            {group.issues.map((issue, index) => (
              <li key={index}>
                {issue.message}
                {props.opens !== undefined && issue.nodeId !== undefined && (
                  <Link to={elementIn(props.opens, issue.nodeId)}>Open</Link>
                )}
              </li>
            ))}
          </ul>
        </details>
      ))}
      {props.truncated && (
        <p className="muted trunc-note">
          More {props.severity === 'error' ? 'errors' : 'warnings'} were found than are listed. The
          counts are complete.
        </p>
      )}
    </div>
  );
}

const foldedEndWords = { source: 'Source', target: 'Target', both: 'Both' } as const;

/** The keys an import shortened or left out, on elements or on relationships. */
function ChangedKeyTable(props: { caption: string; changes: readonly ChangedPropertyKey[] }) {
  return (
    <table className="mini-table">
      <caption>{props.caption}</caption>
      <thead>
        <tr>
          <th scope="col">Key</th>
          <th scope="col">What happened</th>
          <th scope="col" className="n">
            Values
          </th>
        </tr>
      </thead>
      <tbody>
        {props.changes.map((change, index) => (
          <tr key={`${String(index)}:${change.key}`}>
            <td>{change.key.trim() === '' ? <em>Blank</em> : <code>{change.key}</code>}</td>
            <td>
              {change.storedAs === undefined ? (
                'Left out, with its values'
              ) : (
                <>
                  Shortened to <code>{change.storedAs}</code>
                </>
              )}
            </td>
            <td className="n">{formatNumber(change.values)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What an import left out of one Reference field, in words: "2 not in this model, 1 repeated". */
function leftOutWords(change: LeftOutReferences): string {
  const parts = [
    change.notInModel > 0 && `${formatNumber(change.notInModel)} not in this model`,
    change.itself > 0 && `${formatNumber(change.itself)} the element itself`,
    change.repeated > 0 && `${formatNumber(change.repeated)} repeated`,
    change.overLimit > 0 && `${formatNumber(change.overLimit)} past the first ${maxReferences}`,
  ].filter((part): part is string => typeof part === 'string');
  const sentences = parts.length > 0 ? [parts.join(', ')] : [];
  if (change.removed > 0) {
    sentences.push(
      `${counted(change.removed, 'field')} left with none ${change.removed === 1 ? 'was' : 'were'} removed`,
    );
  }
  return sentences.join('. ');
}

/** The references an import left out, per field (summed over the model's elements). */
function LeftOutReferencesTable(props: { changes: readonly LeftOutReferences[] }) {
  return (
    <table className="mini-table">
      <thead>
        <tr>
          <th scope="col">Field</th>
          <th scope="col">Left out</th>
          <th scope="col" className="n">
            Elements
          </th>
        </tr>
      </thead>
      <tbody>
        {props.changes.map((change, index) => (
          <tr key={`${String(index)}:${change.key}`}>
            <td>
              <code>{change.key}</code>
            </td>
            <td>{leftOutWords(change)}</td>
            <td className="n">{formatNumber(change.elements)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The sections of an OEF import report and the validation warnings. */
export function ReportSections(props: {
  report?: OefMappingReport;
  validation: JgfValidationResult;
  /** Custom keys on the model's relationships, added as defined properties by the save. */
  newProperties?: readonly AddedRelationshipProperty[];
  /** Custom keys on the model's elements, added as element properties by the save. */
  newElementProperties?: readonly AddedElementProperty[];
  /** Keys on the model's relationships that were too long (shortened) or blank (left out). */
  changedKeys?: readonly ChangedRelationshipKey[];
  /** The same for the custom metadata on the model's elements. */
  changedElementKeys?: readonly ChangedPropertyKey[];
  /** What the import left out of the elements' Reference fields, per field. */
  leftOutReferences?: readonly LeftOutReferences[];
  opens?: OpensIn;
  /** Rejected import: the Errors section comes first and is open. */
  rejected?: boolean;
}) {
  const { report, validation, opens } = props;
  const sections: ReactNode[] = [];

  if (props.rejected === true) {
    sections.push(
      <Section
        key="errors"
        id="errors"
        title="Errors"
        summary={`${formatNumber(validation.errorCount)} · nothing was saved`}
        open
        one
      >
        <IssueGroups
          issues={validation.errors}
          severity="error"
          truncated={validation.truncated}
          open
        />
      </Section>,
    );
  }

  if (report) {
    const created = sum(Object.values(report.elements.mapped));
    const createdRelationships = sum(Object.values(report.relationships.mapped));
    const elementsSkipped = skippedTotal(report.elements.skipped);
    const relationshipsSkipped = skippedTotal(report.relationships.skipped);
    const { functions, properties, relationships } = report;
    const byArchimateType = nonZeroDescending(report.elements.mappedByElementType);
    const foldedByType = nonZeroDescending(report.elements.folded);
    const mappedProperties = sum(Object.values(properties.mapped));
    // Custom keys on elements and relationships become defined properties (New properties).
    const notTranslated = sum(Object.values(properties.valuesNotTranslated));

    sections.push(
      <Section
        key="elements"
        id="elements"
        title="Elements"
        summary={[
          `${formatNumber(created)} created`,
          ...nodeTypes
            .filter((type) => report.elements.mapped[type] > 0)
            .map((type) => `${type} ${formatNumber(report.elements.mapped[type])}`),
        ].join(' · ')}
      >
        <div>
          <CountTable
            caption="Created, by type"
            rows={nodeTypes.map((type) => [
              <span className="t" key={type}>
                <TypeMark type={type} />
                {type}
              </span>,
              report.elements.mapped[type],
              type,
            ])}
          />
          <p className="muted note">
            {counted(report.elements.total, 'element')} read in the file.
          </p>
        </div>
        <CountTable
          caption="Created, by ArchiMate type"
          rows={byArchimateType.map(([type, count]) => [type, count, type])}
        />
      </Section>,
      <Section
        key="relationships"
        id="relationships"
        title="Relationships"
        summary={[
          `${formatNumber(createdRelationships)} created`,
          ...edgeTypes
            .filter((type) => relationships.mapped[type] > 0)
            .map((type) => `${type} ${formatNumber(relationships.mapped[type])}`),
          `${formatNumber(relationships.total)} read`,
        ].join(' · ')}
      >
        <div>
          <CountTable
            caption="Created, by type"
            rows={edgeTypes.map((type) => [
              <span className="t" key={type}>
                <EdgeSample type={type} />
                {type}
              </span>,
              relationships.mapped[type],
              type,
            ])}
          />
          <p className="muted note">
            {counted(relationships.total, 'relationship')} read in the file.
          </p>
        </div>
      </Section>,
      <Section
        key="functions"
        id="functions"
        title="Functions"
        summary={`${formatNumber(functions.folded)} folded into ${counted(functions.hosts, 'element')} · ${formatNumber(functions.keptAsNodes.length)} kept as elements`}
      >
        <div>
          <p>
            {counted(functions.folded, 'function')}{' '}
            {functions.folded === 1 ? 'became an entry' : 'became entries'} in the Functions list of{' '}
            {counted(functions.hosts, 'element')}.
          </p>
          <CountTable
            rows={[
              ['Already listed, not added twice', functions.duplicateEntries, 'duplicates'],
              ['Names cut short', functions.entriesTruncated, 'truncated'],
              ['Not added (the limit on entries was reached)', functions.entriesNotAdded, 'cap'],
              [
                'Description or properties not carried over',
                functions.foldedWithDetailsNotCarried,
                'details',
              ],
            ]}
          />
          <CountTable
            caption="Folded, by ArchiMate type"
            rows={foldedByType.map(([type, count]) => [type, count, type])}
          />
        </div>
        <table className="mini-table">
          <caption>Kept as elements (no application to fold into)</caption>
          <tbody>
            {functions.keptAsNodes.length === 0 ? (
              <tr>
                <td className="muted">None</td>
              </tr>
            ) : (
              functions.keptAsNodes.map((kept) => (
                <tr key={kept.id}>
                  <td>
                    {opens === undefined ? (
                      kept.name || kept.id
                    ) : (
                      <Link to={elementIn(opens, kept.id)}>{kept.name || kept.id}</Link>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </Section>,
      <Section
        key="skipped"
        id="skipped"
        title="Skipped"
        summary={`${counted(elementsSkipped, 'element')} · ${counted(relationshipsSkipped, 'relationship')}`}
      >
        <SkippedTable caption="Elements" counts={report.elements.skipped} />
        <SkippedTable caption="Relationships" counts={relationships.skipped} />
      </Section>,
      <Section
        key="folded"
        id="folded"
        title="Folded ends"
        summary={
          relationships.foldedEnds.count === 0
            ? 'None'
            : `${counted(relationships.foldedEnds.count, 'relationship')} not imported`
        }
        one
      >
        {relationships.foldedEnds.count === 0 ? (
          <p className="muted">No relationships were lost to folded functions.</p>
        ) : (
          <>
            <p>
              {counted(relationships.foldedEnds.count, 'relationship')}{' '}
              {relationships.foldedEnds.count === 1 ? "wasn't" : "weren't"} imported because one end
              is a function that was folded into an element.
            </p>
            <table className="mini-table">
              <thead>
                <tr>
                  <th scope="col">Relationship id</th>
                  <th scope="col">ArchiMate type</th>
                  <th scope="col">Folded end</th>
                </tr>
              </thead>
              <tbody>
                {relationships.foldedEnds.listed.map((row, index) => (
                  <tr key={`${row.id}|${index}`}>
                    <td className="mono">{row.id}</td>
                    <td>{row.type}</td>
                    <td>{foldedEndWords[row.end]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {relationships.foldedEnds.truncated && (
              <p className="muted">
                Showing the first {formatNumber(relationships.foldedEnds.listed.length)} of{' '}
                {formatNumber(relationships.foldedEnds.count)}.
              </p>
            )}
          </>
        )}
      </Section>,
      <Section
        key="properties"
        id="properties"
        title="Properties"
        summary={`${formatNumber(mappedProperties)} mapped · ${counted(notTranslated, 'value')} not translated`}
      >
        <CountTable
          caption="Mapped to standard properties"
          rows={nonZeroDescending(properties.mapped).map(([key, count]) => [key, count, key])}
        />
        <CountTable
          caption="Of these, on relationships"
          rows={[
            ...nonZeroDescending(properties.onRelationships.mapped).map(
              ([key, count]): [ReactNode, number, string] => [`Mapped: ${key}`, count, `m|${key}`],
            ),
            ...nonZeroDescending(properties.onRelationships.defaultsApplied).map(
              ([key, count]): [ReactNode, number, string] => [
                `Defaults applied: ${key}`,
                count,
                `d|${key}`,
              ],
            ),
          ]}
        />
        <CountTable
          caption="Other"
          rows={[
            ['Values translated (e.g. "Target state" → Target)', properties.valuesTranslated, 't'],
            ...nonZeroDescending(properties.valuesNotTranslated).map(
              ([key, count]): [ReactNode, number, string] => [
                `Values not translated: ${key}`,
                count,
                `nt|${key}`,
              ],
            ),
            ...nonZeroDescending(properties.defaultsApplied).map(
              ([key, count]): [ReactNode, number, string] => [
                `Defaults applied: ${key}`,
                count,
                `d|${key}`,
              ],
            ),
            ['Keys renamed (the plain name was taken)', properties.renamedKeys, 'renamed'],
            ['Values with no definition in the file', properties.unknownDefinitions, 'unknown'],
          ]}
        />
      </Section>,
      <Section
        key="not-imported"
        id="not-imported"
        title="Not imported"
        summary={`${counted(report.viewsSkipped, 'diagram')} · ${counted(report.organizationItemsSkipped, 'folder')}`}
        one
      >
        <p>
          Diagrams and folders aren&apos;t imported yet: {counted(report.viewsSkipped, 'diagram')}{' '}
          and {counted(report.organizationItemsSkipped, 'folder')} were left out.
        </p>
      </Section>,
    );
  }

  const added = props.newProperties ?? [];
  const addedOnElements = props.newElementProperties ?? [];
  if (added.length > 0 || addedOnElements.length > 0) {
    const fromElements = `${formatNumber(addedOnElements.length)} added from elements`;
    const fromRelationships =
      addedOnElements.length > 0
        ? `${formatNumber(added.length)} from relationships`
        : `${formatNumber(added.length)} added from relationships`;
    const rowsOf = (list: readonly { key: string; values: number }[]) =>
      list.map((property): [ReactNode, number, string] => [
        property.key,
        property.values,
        property.key,
      ]);
    sections.push(
      <Section
        key="new-properties"
        id="new-properties"
        title="New properties"
        summary={[
          ...(addedOnElements.length > 0 ? [fromElements] : []),
          ...(added.length > 0 ? [fromRelationships] : []),
        ].join(', ')}
      >
        <CountTable caption="Added to Element properties" rows={rowsOf(addedOnElements)} />
        <CountTable caption="Added to Relation properties" rows={rowsOf(added)} />
        <p>
          Check their names and kinds in <Link to="/admin/properties">Admin → Properties</Link>.
        </p>
      </Section>,
    );
  }

  const changedKeys = props.changedKeys ?? [];
  const changedElementKeys = props.changedElementKeys ?? [];
  const changedCount = changedKeys.length + changedElementKeys.length;
  if (changedCount > 0) {
    sections.push(
      <Section
        key="changed-keys"
        id="changed-keys"
        title="Property keys changed"
        summary={`${counted(changedCount, 'key')} too long or blank`}
        open
      >
        <p>
          A property key on an element or a relationship can&apos;t be blank or longer than 100
          characters, so these were changed on import.
        </p>
        {changedElementKeys.length > 0 && (
          <ChangedKeyTable caption="On elements" changes={changedElementKeys} />
        )}
        {changedKeys.length > 0 && (
          <ChangedKeyTable caption="On relationships" changes={changedKeys} />
        )}
      </Section>,
    );
  }

  const leftOutReferences = props.leftOutReferences ?? [];
  const leftOut = leftOutTotal(leftOutReferences);
  const removed = removedFields(leftOutReferences);
  if (leftOut > 0 || removed > 0) {
    sections.push(
      <Section
        key="references"
        id="references"
        title="References left out"
        summary={referencesSummary(leftOut, removed)}
        open
      >
        <p>
          {leftOut > 0 &&
            `${counted(leftOut, 'reference')} ${leftOut === 1 ? 'was' : 'were'} left out. `}
          {removed > 0 &&
            `${counted(removed, 'Reference field')} left with no element ${removed === 1 ? 'was' : 'were'} removed. `}
          A Reference field keeps only other elements of this model, each once, at most{' '}
          {maxReferences}.
        </p>
        <LeftOutReferencesTable changes={leftOutReferences} />
      </Section>,
    );
  }

  sections.push(
    <Section
      key="warnings"
      id="warnings"
      title="Warnings"
      summary={
        validation.warningCount === 0
          ? 'None'
          : `${formatNumber(validation.warningCount)}${props.rejected === true ? '' : ' · the model was saved'}`
      }
      open={validation.warningCount > 0 && props.rejected !== true}
      one
    >
      {validation.warningCount === 0 ? (
        <p className="muted">No warnings.</p>
      ) : (
        <IssueGroups
          issues={validation.warnings}
          severity="warning"
          truncated={validation.truncated}
          {...(opens === undefined ? {} : { opens })}
        />
      )}
    </Section>,
  );

  return <div className="sections">{sections}</div>;
}
