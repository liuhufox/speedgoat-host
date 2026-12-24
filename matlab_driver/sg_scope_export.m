function files=sg_scope_export(tg,model,dirOut)
if ~exist(dirOut,'dir'),mkdir(dirOut);end
folder=tempname(tempdir);mkdir(folder);
old=pwd;cleanup=onCleanup(@()cd(old));cd(folder);
sc=getscope(tg);files={};blocks=cell(1,4);
for i=1:numel(sc)
    if ~strcmpi(sc(i).Type,'File'),continue,end
    file=sc(i).FileName;
    [~,name,ext]=fileparts(file);
    SimulinkRealTime.copyFileToHost(tg,file);
    data=SimulinkRealTime.utils.getFileScopeData([name ext]);
    files{end+1}=fullfile(dirOut,sprintf('scope%02d.mat',sc(i).ScopeId));
    save(files{end},'data','-v7.3');
    if model.irq && ~isempty(regexp(name,'^SGH0[1-4]$','once'))
        blocks{str2double(name(end))}=data;
    end
end
if model.irq
    assert(~any(cellfun(@isempty,blocks)),'Missing IRQ scope');
    [packet,frames,slot,header,time_s]=sg_unpack_irq(blocks);
    tail='mpcc_ft_irq_tail.bin'; tailDownloaded=false; irqTail=[];
    try
        SimulinkRealTime.copyFileToHost(tg,tail);
        copyfile(tail,dirOut); tailDownloaded=true;
    catch err
        warning('%s',err.message);
    end
    syncDir=fullfile(model.folder,'pwm_adc_sync');
    unpacked=struct();
    if exist(fullfile(syncDir,'mpcc_ft_irq_log_unpack.m'),'file')
        addpath(syncDir);
        try
            if tailDownloaded && exist(fullfile(syncDir,'mpcc_ft_irq_log_read_tail_file.m'),'file')
                schema=mpcc_ft_irq_log_schema();
                irqTail=mpcc_ft_irq_log_read_tail_file(fullfile(dirOut,tail),schema);
            end
            unpacked=mpcc_ft_irq_log_unpack(packet,irqTail);
        catch err
            warning('IRQ full unpack fallback: %s',err.message);
        end
    end
    files{end+1}=fullfile(dirOut,'irq_10k.mat');
    save(files{end},'packet','frames','slot','header','time_s','tailDownloaded','unpacked','-v7.3');
end
end
